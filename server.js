import express from 'express';
import nodemailer from 'nodemailer';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(__dirname));

const allowedOrigins = new Set([
  'http://localhost:5500',
  'http://127.0.0.1:5500',
]);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin) return next();
  if (allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

const {
  SMTP_HOST,
  SMTP_PORT,
  SMTP_USER,
  SMTP_PASS,
  FROM_EMAIL,
  PORT = 3000,
} = process.env;

if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) {
  console.warn('SMTP_* não definidos. Configure no .env');
}

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: Number(SMTP_PORT),
  secure: Number(SMTP_PORT) === 465,
  auth: {
    user: SMTP_USER,
    pass: SMTP_PASS,
  },
});

const CSV_PATH = path.join(__dirname, 'envios.csv');

const ensureCsvHeader = async () => {
  try {
    await fs.access(CSV_PATH);
  } catch {
    const header = [
      'timestamp',
      'timestamp_brasilia',
      'nome',
      'email',
      'whatsapp',
      'ml_id',
      'ml_server',
      'elo_maximo',
      'max_estrelas',
      'wr_rank',
      'rota',
    ].join(',') + '\n';
    await fs.writeFile(CSV_PATH, header, 'utf8');
  }
};

const escapeCsv = (value) => {
  const v = String(value ?? '');
  if (v.includes('"') || v.includes(',') || v.includes('\n')) {
    return `"${v.replaceAll('"', '""')}"`;
  }
  return v;
};

const parseCsvLine = (line) => {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  result.push(current);
  return result;
};

const createError = (status, message) => Object.assign(new Error(message), { status });

const normalizeAndValidate = (data) => {
  const nome = String(data.nome || '').trim();
  const email = String(data.email || '').trim();
  const whatsapp = String(data.whatsapp || '').trim();
  const mlId = String(data.ml_id || '').trim();
  const mlServer = String(data.ml_server || '').trim();
  const eloMaximo = String(data.elo_maximo || '').trim();
  const maxEstrelasRaw = String(data.max_estrelas || '').trim();
  const maxEstrelas = maxEstrelasRaw.replace(/[^\d]/g, '');
  const wrRank = String(data.wr_rank || '').trim();
  const rota = String(data.rota || '').trim();

  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const whatsappOk = /^[0-9+()\-\s]{8,20}$/.test(whatsapp);
  const estrelasOk = maxEstrelas !== '' && Number.isFinite(Number(maxEstrelas)) && Number(maxEstrelas) >= 0;

  if (!nome || !emailOk || !whatsappOk || !mlId || !mlServer || !eloMaximo || !estrelasOk || !wrRank || !rota) {
    throw createError(400, 'Dados inválidos. Verifique os campos e tente novamente.');
  }

  return {
    nome,
    email,
    whatsapp,
    mlId,
    mlServer,
    eloMaximo,
    maxEstrelas,
    wrRank,
    rota,
  };
};

const escapeHtml = (value) => {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
};

const formatBrasilia = (date) => {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(date);
};

const readLastSubmission = async (email) => {
  try {
    const content = await fs.readFile(CSV_PATH, 'utf8');
    const lines = content.trim().split('\n');
    for (let i = lines.length - 1; i >= 1; i--) {
      const row = parseCsvLine(lines[i]);
      const rowEmail = row[3];
      if (rowEmail && rowEmail === email) {
        return row[0];
      }
    }
  } catch {
    return null;
  }
  return null;
};

const processSubmission = async (payload) => {
  const data = normalizeAndValidate(payload);

  await ensureCsvHeader();
  const last = await readLastSubmission(data.email);
  if (last) {
    const lastDate = new Date(last);
    const diffMs = Date.now() - lastDate.getTime();
    const hours = diffMs / (1000 * 60 * 60);
    if (hours < 24) {
      throw createError(429, 'Envio duplicado. Tente novamente em 24h.');
    }
  }

  const toOrgSubject = `TOXIC E-SPORTS — ${data.nome || 'Candidato'}${data.mlId ? ' | ID ' + data.mlId : ''}`;
  const toOrgText = Object.entries({
    nome: data.nome,
    email: data.email,
    whatsapp: data.whatsapp,
    ml_id: data.mlId,
    ml_server: data.mlServer,
    elo_maximo: data.eloMaximo,
    max_estrelas: data.maxEstrelas,
    wr_rank: data.wrRank,
    rota: data.rota,
  })
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');

  const toUserSubject = 'Inscrição confirmada ✅';
  const toUserText = `Olá${data.nome ? `, ${data.nome}` : ''}!\n\nA TOXIC E-SPORTS agradece pela inscrição. Recebemos seus dados e, em breve, entraremos em contato.\n\nObrigado!`;
  const safeName = escapeHtml(data.nome);
  const toUserHtml = `
    <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111">
      <h2 style="margin:0 0 8px">Inscrição confirmada ✅</h2>
      <p style="margin:0 0 10px">Olá${safeName ? `, <strong>${safeName}</strong>` : ''}!</p>
      <p style="margin:0 0 10px">
        A TOXIC E-SPORTS agradece pela inscrição. Recebemos seus dados e, em breve, entraremos em contato.
      </p>
      <p style="margin:16px 0 0;color:#666;font-size:12px">
        Se você não realizou esta inscrição, ignore este e-mail.
      </p>
    </div>
  `;

  await transporter.sendMail({
    from: FROM_EMAIL || `TOXIC E-SPORTS <${SMTP_USER}>`,
    to: SMTP_USER,
    subject: toOrgSubject,
    text: toOrgText,
    replyTo: data.email || undefined,
  });

  await transporter.sendMail({
    from: FROM_EMAIL || `TOXIC E-SPORTS <${SMTP_USER}>`,
    to: data.email,
    subject: toUserSubject,
    text: toUserText,
    html: toUserHtml,
  });

  const now = new Date();
  const row = [
    now.toISOString(),
    formatBrasilia(now),
    data.nome,
    data.email,
    data.whatsapp,
    data.mlId,
    data.mlServer,
    data.eloMaximo,
    data.maxEstrelas,
    data.wrRank,
    data.rota,
  ].map(escapeCsv).join(',') + '\n';
  await fs.appendFile(CSV_PATH, row, 'utf8');

  return data;
};

const wantsJson = (req) => {
  const accept = req.headers.accept || '';
  const contentType = req.headers['content-type'] || '';
  return accept.includes('application/json') || contentType.includes('application/json');
};

app.post('/api/inscricao', async (req, res) => {
  try {
    const data = await processSubmission(req.body || {});
    return res.json({ ok: true, nome: data.nome });
  } catch (err) {
    console.error(err);
    const status = err.status || 500;
    const message = err.status ? err.message : 'Falha ao enviar e-mail';
    return res.status(status).json({ error: message });
  }
});

app.post('/apply', async (req, res) => {
  try {
    const data = await processSubmission(req.body || {});
    if (wantsJson(req)) {
      return res.json({ ok: true, nome: data.nome });
    }
    const params = new URLSearchParams();
    if (data.nome) params.set('nome', data.nome);
    return res.redirect(`/obrigado.html?${params.toString()}`);
  } catch (err) {
    console.error(err);
    const status = err.status || 500;
    const message = err.status ? err.message : 'Erro ao enviar. Tente novamente.';
    if (wantsJson(req)) {
      return res.status(status).json({ error: message });
    }
    return res.status(status).send(message);
  }
});

app.listen(PORT, () => {
  console.log(`Servidor iniciado em http://localhost:${PORT}`);
});
