
require("dotenv").config();

const express = require("express");
const path = require("path");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;

const PUBLIC_DIR = path.join(__dirname, "public");

app.disable("x-powered-by");

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
}));

app.use(express.json({
  limit: "20kb",
  strict: true
}));

const apiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    error: "Слишком много запросов. Попробуйте позже."
  }
});

const orderLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    error: "Слишком много попыток заказа. Попробуйте позже."
  }
});

app.use("/api/", apiLimiter);

const CATALOG = Object.freeze({
  "Песок — Вознесеновка": 2000,
  "Песок мытый": 4000,
  "Граншлак": 2000,
  "Щебень 5–20": 3000,
  "Щебень 20–40": 3000,
  "Щебень 40–70": 3000,
  "Щебень доломитовый 5–30": 2500,
  "Отсев гранитный": 1800,
  "Шлак 0–20": 1500
});

function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

async function telegram(method, body) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data.ok) {
    throw new Error(
      data.description || `Telegram API error (${response.status})`
    );
  }

  return data.result;
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "kirilenko-stroy-orders"
  });
});

app.post("/api/orders", orderLimiter, async (req, res) => {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
    return res.status(503).json({
      error: "Приём заказов временно недоступен. Попробуйте позже."
    });
  }

  if (
    !req.body ||
    typeof req.body !== "object" ||
    Array.isArray(req.body)
  ) {
    return res.status(400).json({
      error: "Некорректные данные заявки."
    });
  }

  const { customer, items: incomingItems, consent } = req.body;

  if (consent !== true) {
    return res.status(400).json({
      error: "Необходимо согласие на обработку данных."
    });
  }

  if (
    !customer ||
    typeof customer !== "object" ||
    Array.isArray(customer)
  ) {
    return res.status(400).json({
      error: "Не заполнены данные заказчика."
    });
  }

  const name = cleanText(customer.name, 60);
  const phone = cleanText(customer.phone, 25);
  const address = cleanText(customer.address, 180);
  const comment = cleanText(customer.comment, 500);

  const normalizedPhone = phone.replace(/[^\d+]/g, "");

  if (
    name.length < 2 ||
    !/^[\p{L}\p{M} .'-]+$/u.test(name)
  ) {
    return res.status(400).json({
      error: "Проверьте имя: используйте только буквы."
    });
  }

  if (!/^\+?\d{10,15}$/.test(normalizedPhone)) {
    return res.status(400).json({
      error: "Проверьте номер телефона."
    });
  }

  if (address.length < 5) {
    return res.status(400).json({
      error: "Укажите адрес доставки или самовывоза."
    });
  }

  if (
    !Array.isArray(incomingItems) ||
    incomingItems.length < 1 ||
    incomingItems.length > Object.keys(CATALOG).length
  ) {
    return res.status(400).json({
      error: "Некорректный список товаров."
    });
  }

  const items = [];
  const seen = new Set();

  for (const raw of incomingItems) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return res.status(400).json({
        error: "Некорректный товар в заявке."
      });
    }

    const productName = cleanText(raw.name, 100);
    const quantity = raw.quantity;

    if (
      !Object.prototype.hasOwnProperty.call(CATALOG, productName) ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 1000 ||
      seen.has(productName)
    ) {
      return res.status(400).json({
        error: "В заказе обнаружены некорректные товары или количество."
      });
    }

    seen.add(productName);

    items.push({
      name: productName,
      quantity,
      price: CATALOG[productName]
    });
  }

  const total = items.reduce(
    (sum, item) => sum + item.price * item.quantity,
    0
  );

  const orderLines = items.map(item => {
    const subtotal = item.price * item.quantity;

    return `• ${escapeHtml(item.name)} — ${item.quantity} м³ × ${item.price.toLocaleString("ru-RU")} ₽ = ${subtotal.toLocaleString("ru-RU")} ₽`;
  });

  const message = [
    "📦 <b>Новый заказ с сайта</b>",
    "",
    `<b>Имя:</b> ${escapeHtml(name)}`,
    `<b>Телефон:</b> ${escapeHtml(phone)}`,
    `<b>Адрес доставки:</b> ${escapeHtml(address)}`,
    "",
    "<b>Товары:</b>",
    ...orderLines,
    "",
    `<b>Предварительная сумма:</b> ${total.toLocaleString("ru-RU")} ₽`,
    "<i>Итоговая стоимость доставки уточняется менеджером.</i>",
    comment
      ? `\n<b>Комментарий:</b> ${escapeHtml(comment)}`
      : ""
  ].filter(Boolean).join("\n");

  try {
    await telegram("sendMessage", {
      chat_id: ADMIN_CHAT_ID,
      text: message,
      parse_mode: "HTML",
      disable_web_page_preview: true
    });

    return res.status(200).json({ ok: true });

  } catch (error) {
    console.error("Telegram sendMessage failed:", error.message);

    return res.status(502).json({
      error: "Не удалось отправить заявку. Попробуйте позже."
    });
  }
});

// Неизвестные API-маршруты не должны возвращать HTML сайта.
app.use("/api", (_req, res) => {
  res.status(404).json({
    error: "API-маршрут не найден."
  });
});

// Раздача файлов сайта.
app.use(express.static(PUBLIC_DIR, {
  extensions: ["html"],
  index: "index.html"
}));

// Для остальных страниц без расширения возвращаем главную.
app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  if (path.extname(req.path)) return next();

  res.sendFile(path.join(PUBLIC_DIR, "index.html"), error => {
    if (error && !res.headersSent) {
      res.status(404).send("Страница не найдена.");
    }
  });
});

// Обработка ошибок JSON и внутренних ошибок сервера.
app.use((error, _req, res, _next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({
      error: "Получены некорректные данные."
    });
  }

  if (error.type === "entity.too.large") {
    return res.status(413).json({
      error: "Размер запроса слишком большой."
    });
  }

  console.error("Server error:", error.message);

  if (!res.headersSent) {
    res.status(500).json({
      error: "Внутренняя ошибка сервера."
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Website and order API listening on port ${PORT}`);

  if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
    console.warn(
      "Set BOT_TOKEN and ADMIN_CHAT_ID to enable Telegram order delivery."
    );
  }
});
