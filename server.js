const http = require("http");
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const ADMIN_USER = process.env.ADMIN_USER || "lagartixa";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "lagartixa2026";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const BOOKINGS_FILE = path.join(DATA_DIR, "bookings.json");
const OUTBOX_DIR = path.join(DATA_DIR, "outbox");
const CALENDAR_DIR = path.join(DATA_DIR, "calendar");

const sessions = new Map();

function setCors(req, res) {
  const origin = req.headers.origin || "";
  const allowed = ALLOWED_ORIGIN === "*" || origin === ALLOWED_ORIGIN ? origin || "*" : "";
  if (allowed) res.setHeader("Access-Control-Allow-Origin", allowed);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Credentials", "true");
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function text(res, status, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": contentType });
  res.end(body);
}

function parseCookies(req) {
  return Object.fromEntries(
    (req.headers.cookie || "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
      })
  );
}

function isAuthed(req) {
  const token = parseCookies(req).lagartixa_session;
  const session = token && sessions.get(token);
  if (!session) return false;
  if (session.expiresAt < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        req.destroy();
        reject(new Error("Payload muito grande."));
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("JSON inválido."));
      }
    });
  });
}

async function ensureDataFiles() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(OUTBOX_DIR, { recursive: true });
  await fs.mkdir(CALENDAR_DIR, { recursive: true });
  try {
    await fs.access(BOOKINGS_FILE);
  } catch {
    await fs.writeFile(BOOKINGS_FILE, "[]\n", "utf8");
  }
}

async function readBookings() {
  await ensureDataFiles();
  const raw = await fs.readFile(BOOKINGS_FILE, "utf8");
  return JSON.parse(raw || "[]");
}

async function writeBookings(bookings) {
  await fs.writeFile(BOOKINGS_FILE, `${JSON.stringify(bookings, null, 2)}\n`, "utf8");
}

function isValidDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value || "") && !Number.isNaN(new Date(`${value}T00:00:00`).getTime());
}

function isValidTime(value) {
  return /^\d{2}:\d{2}$/.test(value || "");
}

function localDateTime(date, time) {
  return new Date(`${date}T${time}:00`);
}

function addHours(date, hours) {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

function startOfToday() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return today;
}

function isPastSlot(start) {
  return start <= new Date();
}

function buildSlots(date, bookings) {
  const startHours = [8, 10, 12, 14, 16];
  const dayBookings = bookings.filter((booking) => booking.date === date && booking.status !== "cancelled");
  return startHours.map((hour) => {
    const time = `${String(hour).padStart(2, "0")}:00`;
    const start = localDateTime(date, time);
    const end = addHours(start, 2);
    const past = start < startOfToday() || isPastSlot(start);
    const occupiedBy = dayBookings.find((booking) =>
      overlaps(start, end, localDateTime(booking.date, booking.time), addHours(localDateTime(booking.date, booking.time), 2))
    );
    return {
      time,
      label: `${time} - ${String(hour + 2).padStart(2, "0")}:00`,
      available: !past && !occupiedBy,
      bookingId: occupiedBy?.id || null,
      unavailableReason: occupiedBy ? "booked" : past ? "past" : null
    };
  });
}

function getRange(view, dateValue) {
  const date = new Date(`${dateValue}T00:00:00`);
  const start = new Date(date);
  const end = new Date(date);

  if (view === "week") {
    const day = start.getDay();
    const diff = day === 0 ? -6 : 1 - day;
    start.setDate(start.getDate() + diff);
    end.setTime(start.getTime());
    end.setDate(end.getDate() + 6);
  } else if (view === "month") {
    start.setDate(1);
    end.setMonth(start.getMonth() + 1, 0);
  }

  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10)
  };
}

function formatDateTime(date, time) {
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "full",
    timeStyle: "short"
  }).format(localDateTime(date, time));
}

function confirmationEmail(booking) {
  return `<!doctype html>
<html lang="pt-BR">
<body style="margin:0;background:#f5f3ef;font-family:Arial,sans-serif;color:#1c2421">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:28px">
    <tr><td align="center">
      <table role="presentation" width="620" cellpadding="0" cellspacing="0" style="max-width:620px;background:#ffffff;border-radius:14px;overflow:hidden">
        <tr><td style="padding:28px;background:#1c2421;color:#ffffff">
          <img src="${BASE_URL}/assets/logo-lagartixa-bike-fit-2.png" width="92" alt="Studio Lagartixa Bike Fit" style="display:block;margin-bottom:18px;border-radius:12px">
          <h1 style="margin:0;font-size:26px">Agendamento confirmado</h1>
        </td></tr>
        <tr><td style="padding:28px">
          <p style="font-size:17px;line-height:1.55">Olá, ${escapeHtml(booking.name)}.</p>
          <p style="font-size:17px;line-height:1.55">Seu agendamento foi confirmado para <strong>${formatDateTime(booking.date, booking.time)}</strong>.</p>
          <p style="font-size:17px;line-height:1.55">Estamos esperando você no Studio Lagartixa Bike Fit no dia e horário escolhidos para proporcionar a melhor experiência possível e ajudar você a alcançar ainda mais conforto e desempenho sobre a bicicleta.</p>
          <p style="margin-top:28px;color:#66736c">Duração da sessão: 2 horas.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function icsDate(date, time) {
  return `${date.replaceAll("-", "")}T${time.replace(":", "")}00`;
}

function buildIcs(booking) {
  const start = icsDate(booking.date, booking.time);
  const endDate = addHours(localDateTime(booking.date, booking.time), 2);
  const end = `${endDate.toISOString().slice(0, 10).replaceAll("-", "")}T${String(endDate.getHours()).padStart(2, "0")}${String(endDate.getMinutes()).padStart(2, "0")}00`;
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Lagartixa Bike Fit//Agendamento//PT-BR",
    "BEGIN:VEVENT",
    `UID:${booking.id}@lagartixa-bike-fit`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`,
    `DTSTART:${start}`,
    `DTEND:${end}`,
    `SUMMARY:Bike Fit - ${booking.name}`,
    `DESCRIPTION:Telefone: ${booking.phone}\\nE-mail: ${booking.email}`,
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");
}

async function afterBookingCreated(booking) {
  const emailHtml = confirmationEmail(booking);
  await fs.writeFile(path.join(OUTBOX_DIR, `${booking.id}.html`), emailHtml, "utf8");
  await fs.writeFile(path.join(CALENDAR_DIR, `${booking.id}.ics`), buildIcs(booking), "utf8");

  if (process.env.EMAIL_WEBHOOK_URL) {
    await fetch(process.env.EMAIL_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to: booking.email,
        subject: "Agendamento confirmado - Lagartixa Bike Fit",
        html: emailHtml
      })
    });
  }

  if (process.env.GOOGLE_CALENDAR_WEBHOOK_URL) {
    await fetch(process.env.GOOGLE_CALENDAR_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        summary: `Bike Fit - ${booking.name}`,
        description: `Telefone: ${booking.phone}\nE-mail: ${booking.email}`,
        start: `${booking.date}T${booking.time}:00`,
        end: addHours(localDateTime(booking.date, booking.time), 2).toISOString(),
        booking
      })
    });
  }
}

async function handleApi(req, res) {
  const url = new URL(req.url, BASE_URL);

  if (req.method === "GET" && url.pathname === "/api/availability") {
    const date = url.searchParams.get("date");
    if (!isValidDate(date)) return json(res, 400, { error: "Data inválida." });
    const bookings = await readBookings();
    return json(res, 200, { date, slots: buildSlots(date, bookings) });
  }

  if (req.method === "POST" && url.pathname === "/api/bookings") {
    const body = await readBody(req);
    const required = ["name", "email", "phone", "date", "time"];
    const missing = required.filter((key) => !String(body[key] || "").trim());
    if (missing.length) return json(res, 400, { error: "Preencha todos os campos obrigatórios." });
    if (!isValidDate(body.date) || !isValidTime(body.time)) return json(res, 400, { error: "Data ou horário inválido." });

    const bookings = await readBookings();
    const slot = buildSlots(body.date, bookings).find((item) => item.time === body.time);
    if (!slot) return json(res, 400, { error: "Horário fora da agenda de atendimento." });
    if (slot.unavailableReason === "past") return json(res, 409, { error: "Escolha um horário após a hora atual." });
    if (!slot.available) return json(res, 409, { error: "Este horário acabou de ser reservado. Escolha outro horário." });

    const booking = {
      id: crypto.randomUUID(),
      name: String(body.name).trim(),
      email: String(body.email).trim().toLowerCase(),
      phone: String(body.phone).trim(),
      date: body.date,
      time: body.time,
      durationHours: 2,
      status: "confirmed",
      createdAt: new Date().toISOString()
    };

    bookings.push(booking);
    bookings.sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`));
    await writeBookings(bookings);
    await afterBookingCreated(booking);
    return json(res, 201, { booking });
  }

  if (req.method === "POST" && url.pathname === "/api/admin/login") {
    const body = await readBody(req);
    if (body.user !== ADMIN_USER || body.password !== ADMIN_PASSWORD) {
      return json(res, 401, { error: "Usuário ou senha inválidos." });
    }
    const token = crypto.createHmac("sha256", SESSION_SECRET).update(crypto.randomUUID()).digest("hex");
    sessions.set(token, { user: ADMIN_USER, expiresAt: Date.now() + 1000 * 60 * 60 * 10 });
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": `lagartixa_session=${encodeURIComponent(token)}; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=36000`
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/logout") {
    const token = parseCookies(req).lagartixa_session;
    if (token) sessions.delete(token);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": "lagartixa_session=; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=0"
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname.startsWith("/api/admin/")) {
    if (!isAuthed(req)) return json(res, 401, { error: "Faça login para acessar a agenda." });

    if (req.method === "GET" && url.pathname === "/api/admin/bookings") {
      const view = url.searchParams.get("view") || "day";
      const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
      if (!["day", "week", "month"].includes(view) || !isValidDate(date)) {
        return json(res, 400, { error: "Filtro inválido." });
      }
      const range = getRange(view, date);
      const bookings = (await readBookings()).filter((booking) => booking.date >= range.start && booking.date <= range.end);
      const days = [];
      const cursor = new Date(`${range.start}T00:00:00`);
      const end = new Date(`${range.end}T00:00:00`);
      while (cursor <= end) {
        const day = cursor.toISOString().slice(0, 10);
        days.push({ date: day, slots: buildSlots(day, bookings) });
        cursor.setDate(cursor.getDate() + 1);
      }
      return json(res, 200, { view, range, bookings, days });
    }
  }

  json(res, 404, { error: "Rota não encontrada." });
}

const server = http.createServer(async (req, res) => {
  setCors(req, res);

  // Handle preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (req.url.startsWith("/api/")) {
      await handleApi(req, res);
    } else {
      text(res, 404, "Not found.");
    }
  } catch (error) {
    console.error(error);
    json(res, 500, { error: error.message || "Erro interno." });
  }
});

ensureDataFiles().then(() => {
  server.listen(PORT, () => {
    console.log(`Lagartixa Bike Fit rodando em ${BASE_URL}`);
    console.log(`Admin: ${ADMIN_USER} / ${ADMIN_PASSWORD}`);
  });
});
