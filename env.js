/* يقرأ ملف .env إن وُجد (بدون مكتبات خارجية). القيم الموجودة في متغيرات البيئة لها الأولوية. */
const fs = require('fs');
const path = require('path');
try {
  const file = path.join(__dirname, '.env');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const m = t.match(/^([\w.]+)\s*=\s*(.*)$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    }
  }
} catch (e) { console.warn('تعذّرت قراءة .env:', e.message); }
