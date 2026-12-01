'use strict';
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA = path.join(ROOT, "data");
const PORT = Number(process.env.PORT || 4173);
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, "jassar.sqlite"));
db.exec([
  "PRAGMA foreign_keys = ON;",
  "PRAGMA journal_mode = WAL;",
  "PRAGMA busy_timeout = 5000;",
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS accounts (code TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, normal_balance TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT NOT NULL UNIQUE, barcode TEXT UNIQUE, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT 'حبة', purchase_price REAL NOT NULL DEFAULT 0, sale_price REAL NOT NULL DEFAULT 0, stock REAL NOT NULL DEFAULT 0, reorder_level REAL NOT NULL DEFAULT 5, expiry_date TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS sales (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_no TEXT UNIQUE, customer_name TEXT NOT NULL DEFAULT '', payment_method TEXT NOT NULL, subtotal REAL NOT NULL, discount REAL NOT NULL DEFAULT 0, vat_rate REAL NOT NULL DEFAULT 0, vat_amount REAL NOT NULL DEFAULT 0, total REAL NOT NULL, cost_total REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'completed', created_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS sale_items (id INTEGER PRIMARY KEY AUTOINCREMENT, sale_id INTEGER NOT NULL REFERENCES sales(id), product_id INTEGER NOT NULL REFERENCES products(id), product_name TEXT NOT NULL, qty REAL NOT NULL, unit_price REAL NOT NULL, cost_price REAL NOT NULL, line_total REAL NOT NULL);",
  "CREATE TABLE IF NOT EXISTS purchases (id INTEGER PRIMARY KEY AUTOINCREMENT, purchase_no TEXT UNIQUE, supplier_name TEXT NOT NULL DEFAULT '', payment_method TEXT NOT NULL, subtotal REAL NOT NULL, vat_rate REAL NOT NULL DEFAULT 0, vat_amount REAL NOT NULL DEFAULT 0, total REAL NOT NULL, status TEXT NOT NULL DEFAULT 'posted', created_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS purchase_items (id INTEGER PRIMARY KEY AUTOINCREMENT, purchase_id INTEGER NOT NULL REFERENCES purchases(id), product_id INTEGER NOT NULL REFERENCES products(id), product_name TEXT NOT NULL, qty REAL NOT NULL, unit_cost REAL NOT NULL, line_total REAL NOT NULL);",
  "CREATE TABLE IF NOT EXISTS expenses (id INTEGER PRIMARY KEY AUTOINCREMENT, description TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'عام', amount REAL NOT NULL, payment_method TEXT NOT NULL, created_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS journal_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, ref_type TEXT NOT NULL, ref_id INTEGER NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS journal_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, journal_id INTEGER NOT NULL REFERENCES journal_entries(id), account_code TEXT NOT NULL REFERENCES accounts(code), account_name TEXT NOT NULL, debit REAL NOT NULL DEFAULT 0, credit REAL NOT NULL DEFAULT 0);",
  "CREATE INDEX IF NOT EXISTS idx_products_name ON products(name);",
  "CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);",
  "CREATE INDEX IF NOT EXISTS idx_purchases_created ON purchases(created_at);"
].join("\n"));

const defaultSettings = {
  pharmacy_name: "صيدلية جسار للأدوية",
  country: "اليمن",
  currency: "ر.ي",
  vat_rate: "0",
  low_stock_default: "5",
  invoice_prefix: "JASSAR",
  phone: "",
  address: "",
  tax_number: ""
};
for (const [key, value] of Object.entries(defaultSettings)) {
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)").run(key, value);
}
const accountSeeds = [
  ["1000", "الصندوق", "asset", "debit"],
  ["1010", "البنك", "asset", "debit"],
  ["1100", "الذمم المدينة", "asset", "debit"],
  ["1200", "مخزون الأدوية", "asset", "debit"],
  ["1300", "ضريبة مدخلات", "asset", "debit"],
  ["2000", "الموردون", "liability", "credit"],
  ["2100", "ضريبة مخرجات", "liability", "credit"],
  ["3000", "رأس المال / رصيد افتتاحي", "equity", "credit"],
  ["4000", "إيرادات المبيعات", "revenue", "credit"],
  ["5000", "تكلفة البضاعة المباعة", "expense", "debit"],
  ["6000", "المصروفات التشغيلية", "expense", "debit"],
  ["6100", "تسويات ونواقص المخزون", "expense", "debit"]
];
const seedAccount = db.prepare("INSERT OR IGNORE INTO accounts(code,name,type,normal_balance) VALUES(?,?,?,?)");
for (const account of accountSeeds) seedAccount.run(...account);

function now() { return new Date().toISOString(); }
function round(value) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }
function number(value, label, min) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < (min || 0)) throw new Error("تحقق من قيمة: " + label);
  return parsed;
}
function getSettings() {
  const values = Object.fromEntries(db.prepare("SELECT key,value FROM settings").all().map(function(row) { return [row.key, row.value]; }));
  return Object.assign({}, defaultSettings, values, {
    vat_rate: Number(values.vat_rate || 0),
    low_stock_default: Number(values.low_stock_default || 5)
  });
}
function transaction(work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch (_) {}
    throw error;
  }
}
function postJournal(refType, refId, description, lines) {
  const normalized = lines.map(function(line) {
    return {
      account_code: String(line.account_code),
      account_name: String(line.account_name),
      debit: round(line.debit || 0),
      credit: round(line.credit || 0)
    };
  }).filter(function(line) { return line.debit > 0 || line.credit > 0; });
  const debit = round(normalized.reduce(function(sum, line) { return sum + line.debit; }, 0));
  const credit = round(normalized.reduce(function(sum, line) { return sum + line.credit; }, 0));
  if (Math.abs(debit - credit) > 0.01) throw new Error("القيد المحاسبي غير متوازن، أوقفنا العملية لحماية البيانات.");
  const journalId = Number(db.prepare("INSERT INTO journal_entries(ref_type,ref_id,description,created_at) VALUES(?,?,?,?)").run(refType, refId, description, now()).lastInsertRowid);
  const insertLine = db.prepare("INSERT INTO journal_lines(journal_id,account_code,account_name,debit,credit) VALUES(?,?,?,?,?)");
  for (const line of normalized) insertLine.run(journalId, line.account_code, line.account_name, line.debit, line.credit);
}
function dashboardData() {
  const settings = getSettings();
  const today = new Date().toISOString().slice(0, 10);
  const salesToday = db.prepare("SELECT COALESCE(SUM(total),0) AS total, COALESCE(SUM(cost_total),0) AS cost FROM sales WHERE status='completed' AND substr(created_at,1,10)=?").get(today);
  const productStats = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(stock*purchase_price),0) AS value FROM products WHERE is_active=1").get();
  const low = db.prepare("SELECT COUNT(*) AS count FROM products WHERE is_active=1 AND stock<=reorder_level").get().count;
  const expiring = db.prepare("SELECT COUNT(*) AS count FROM products WHERE is_active=1 AND expiry_date<>'' AND date(expiry_date)<=date('now','+90 day')").get().count;
  const trialBalance = db.prepare("SELECT a.code,a.name,a.type,a.normal_balance,COALESCE(SUM(l.debit),0) AS debit,COALESCE(SUM(l.credit),0) AS credit FROM accounts a LEFT JOIN journal_lines l ON l.account_code=a.code GROUP BY a.code,a.name,a.type,a.normal_balance ORDER BY a.code").all().map(function(row) {
    return Object.assign({}, row, { debit: round(row.debit), credit: round(row.credit), balance: round(row.normal_balance === "debit" ? row.debit - row.credit : row.credit - row.debit) });
  });
  const lastSeven = [];
  for (let offset = 6; offset >= 0; offset--) {
    const day = new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
    const total = db.prepare("SELECT COALESCE(SUM(total),0) AS total FROM sales WHERE status='completed' AND substr(created_at,1,10)=?").get(day).total;
    lastSeven.push({ day: day, total: round(total) });
  }
  return {
    settings: settings,
    stats: {
      sales_today: round(salesToday.total),
      gross_profit_today: round(salesToday.total - salesToday.cost),
      product_count: productStats.count,
      inventory_value: round(productStats.value),
      low_stock_count: low,
      expiring_count: expiring
    },
    products: db.prepare("SELECT * FROM products WHERE is_active=1 ORDER BY name COLLATE NOCASE").all(),
    sales: db.prepare("SELECT s.*,COUNT(i.id) AS item_count FROM sales s LEFT JOIN sale_items i ON i.sale_id=s.id GROUP BY s.id ORDER BY s.id DESC LIMIT 10").all(),
    purchases: db.prepare("SELECT * FROM purchases ORDER BY id DESC LIMIT 10").all(),
    expenses: db.prepare("SELECT * FROM expenses ORDER BY id DESC LIMIT 10").all(),
    low_stock: db.prepare("SELECT * FROM products WHERE is_active=1 AND stock<=reorder_level ORDER BY stock ASC,name LIMIT 8").all(),
    expiring: db.prepare("SELECT * FROM products WHERE is_active=1 AND expiry_date<>'' AND date(expiry_date)<=date('now','+90 day') ORDER BY date(expiry_date) LIMIT 8").all(),
    trial_balance: trialBalance,
    weekly_sales: lastSeven
  };
}
function json(res, status, data, headers) {
  const body = JSON.stringify(data);
  res.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  }, headers || {}));
  res.end(body);
}
function readJson(req) {
  return new Promise(function(resolve, reject) {
    let content = "";
    req.on("data", function(chunk) {
      content += chunk;
      if (content.length > 2 * 1024 * 1024) {
        reject(new Error("حجم الطلب كبير جدًا."));
        req.destroy();
      }
    });
    req.on("end", function() {
      if (!content) return resolve({});
      try { resolve(JSON.parse(content)); } catch (_) { reject(new Error("صيغة البيانات غير صحيحة.")); }
    });
    req.on("error", reject);
  });
}
function paymentAccount(method) {
  if (method === "card") return ["1010", "البنك"];
  if (method === "credit") return ["1100", "الذمم المدينة"];
  return ["1000", "الصندوق"];
}
function makeInvoice(prefix, id, kind) {
  const date = new Date().toISOString().slice(2, 10).replace(/-/g, "");
  return String(prefix || "JASSAR") + "-" + (kind || "S") + "-" + date + "-" + String(id).padStart(5, "0");
}
function createProduct(data) {
  const name = String(data.name || "").trim();
  if (!name) throw new Error("اسم الصنف مطلوب.");
  const settings = getSettings();
  const sku = String(data.sku || ("SKU-" + Date.now().toString().slice(-7))).trim();
  const barcode = String(data.barcode || "").trim() || null;
  const purchasePrice = number(data.purchase_price, "سعر الشراء");
  const salePrice = number(data.sale_price, "سعر البيع");
  const stock = number(data.stock, "الكمية");
  const reorder = number(data.reorder_level == null ? settings.low_stock_default : data.reorder_level, "حد التنبيه");
  const result = db.prepare("INSERT INTO products(sku,barcode,name,category,unit,purchase_price,sale_price,stock,reorder_level,expiry_date,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(sku, barcode, name, String(data.category || "").trim(), String(data.unit || "حبة"), purchasePrice, salePrice, stock, reorder, String(data.expiry_date || ""), now(), now());
  const id = Number(result.lastInsertRowid);
  const openingValue = round(stock * purchasePrice);
  if (openingValue > 0) postJournal("product_opening", id, "رصيد افتتاحي للصنف: " + name, [
    { account_code: "1200", account_name: "مخزون الأدوية", debit: openingValue },
    { account_code: "3000", account_name: "رأس المال / رصيد افتتاحي", credit: openingValue }
  ]);
  return id;
}
function updateProduct(id, data) {
  const old = db.prepare("SELECT * FROM products WHERE id=? AND is_active=1").get(id);
  if (!old) throw new Error("الصنف غير موجود.");
  const name = String(data.name || "").trim();
  if (!name) throw new Error("اسم الصنف مطلوب.");
  const stock = number(data.stock, "الكمية");
  const purchasePrice = number(data.purchase_price, "سعر الشراء");
  const salePrice = number(data.sale_price, "سعر البيع");
  const reorder = number(data.reorder_level, "حد التنبيه");
  db.prepare("UPDATE products SET sku=?,barcode=?,name=?,category=?,unit=?,purchase_price=?,sale_price=?,stock=?,reorder_level=?,expiry_date=?,updated_at=? WHERE id=?")
    .run(String(data.sku || old.sku).trim(), String(data.barcode || "").trim() || null, name, String(data.category || "").trim(), String(data.unit || "حبة"), purchasePrice, salePrice, stock, reorder, String(data.expiry_date || ""), now(), id);
  const delta = round(stock - old.stock);
  const value = round(Math.abs(delta) * purchasePrice);
  if (Math.abs(delta) > 0.0001 && value > 0) {
    if (delta > 0) postJournal("stock_adjustment", id, "زيادة مخزون: " + name, [
      { account_code: "1200", account_name: "مخزون الأدوية", debit: value },
      { account_code: "3000", account_name: "رأس المال / رصيد افتتاحي", credit: value }
    ]);
    else postJournal("stock_adjustment", id, "نقص مخزون: " + name, [
      { account_code: "6100", account_name: "تسويات ونواقص المخزون", debit: value },
      { account_code: "1200", account_name: "مخزون الأدوية", credit: value }
    ]);
  }
}
function createSale(data) {
  const basket = Array.isArray(data.items) ? data.items : [];
  if (!basket.length) throw new Error("أضف صنفًا واحدًا على الأقل.");
  const quantities = new Map();
  for (const item of basket) {
    const id = Number(item.product_id);
    const qty = number(item.qty, "الكمية", 0.0001);
    quantities.set(id, (quantities.get(id) || 0) + qty);
  }
  const products = [];
  for (const [id, qty] of quantities.entries()) {
    const product = db.prepare("SELECT * FROM products WHERE id=? AND is_active=1").get(id);
    if (!product) throw new Error("أحد الأصناف غير متاح.");
    if (product.stock < qty) throw new Error("الكمية غير كافية للصنف: " + product.name);
    products.push({ product: product, qty: qty, line: round(qty * product.sale_price), cost: round(qty * product.purchase_price) });
  }
  const settings = getSettings();
  const subtotal = round(products.reduce(function(sum, row) { return sum + row.line; }, 0));
  const discount = Math.min(number(data.discount || 0, "الخصم"), subtotal);
  const net = round(subtotal - discount);
  const vatRate = settings.vat_rate;
  const vat = round(net * vatRate / 100);
  const total = round(net + vat);
  const costTotal = round(products.reduce(function(sum, row) { return sum + row.cost; }, 0));
  const method = ["cash", "card", "credit"].includes(data.payment_method) ? data.payment_method : "cash";
  const result = db.prepare("INSERT INTO sales(customer_name,payment_method,subtotal,discount,vat_rate,vat_amount,total,cost_total,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(String(data.customer_name || "").trim(), method, subtotal, discount, vatRate, vat, total, costTotal, "completed", now());
  const saleId = Number(result.lastInsertRowid);
  const invoice = makeInvoice(settings.invoice_prefix, saleId, "S");
  db.prepare("UPDATE sales SET invoice_no=? WHERE id=?").run(invoice, saleId);
  const insertItem = db.prepare("INSERT INTO sale_items(sale_id,product_id,product_name,qty,unit_price,cost_price,line_total) VALUES(?,?,?,?,?,?,?)");
  for (const row of products) {
    insertItem.run(saleId, row.product.id, row.product.name, row.qty, row.product.sale_price, row.product.purchase_price, row.line);
    db.prepare("UPDATE products SET stock=stock-?,updated_at=? WHERE id=?").run(row.qty, now(), row.product.id);
  }
  const cashAccount = paymentAccount(method);
  const lines = [
    { account_code: cashAccount[0], account_name: cashAccount[1], debit: total },
    { account_code: "4000", account_name: "إيرادات المبيعات", credit: net },
    { account_code: "2100", account_name: "ضريبة مخرجات", credit: vat },
    { account_code: "5000", account_name: "تكلفة البضاعة المباعة", debit: costTotal },
    { account_code: "1200", account_name: "مخزون الأدوية", credit: costTotal }
  ];
  postJournal("sale", saleId, "فاتورة بيع " + invoice, lines);
  return { id: saleId, invoice_no: invoice, total: total };
}
function createPurchase(data) {
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length) throw new Error("أضف صنفًا واحدًا على الأقل.");
  const settings = getSettings();
  const lines = [];
  let subtotal = 0;
  for (const item of items) {
    const product = db.prepare("SELECT * FROM products WHERE id=? AND is_active=1").get(Number(item.product_id));
    if (!product) throw new Error("اختر صنفًا صحيحًا.");
    const qty = number(item.qty, "الكمية", 0.0001);
    const cost = number(item.unit_cost, "تكلفة الوحدة");
    const line = round(qty * cost);
    subtotal += line;
    lines.push({ product: product, qty: qty, cost: cost, line: line });
  }
  subtotal = round(subtotal);
  const vatRate = settings.vat_rate;
  const vat = round(subtotal * vatRate / 100);
  const total = round(subtotal + vat);
  const method = ["cash", "card", "credit"].includes(data.payment_method) ? data.payment_method : "credit";
  const result = db.prepare("INSERT INTO purchases(supplier_name,payment_method,subtotal,vat_rate,vat_amount,total,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(String(data.supplier_name || "").trim(), method, subtotal, vatRate, vat, total, "posted", now());
  const id = Number(result.lastInsertRowid);
  const invoice = makeInvoice(settings.invoice_prefix, id, "P");
  db.prepare("UPDATE purchases SET purchase_no=? WHERE id=?").run(invoice, id);
  const insertItem = db.prepare("INSERT INTO purchase_items(purchase_id,product_id,product_name,qty,unit_cost,line_total) VALUES(?,?,?,?,?,?)");
  for (const row of lines) {
    insertItem.run(id, row.product.id, row.product.name, row.qty, row.cost, row.line);
    db.prepare("UPDATE products SET stock=stock+?,purchase_price=?,updated_at=? WHERE id=?").run(row.qty, row.cost, now(), row.product.id);
  }
  const payment = paymentAccount(method);
  postJournal("purchase", id, "فاتورة شراء " + invoice, [
    { account_code: "1200", account_name: "مخزون الأدوية", debit: subtotal },
    { account_code: "1300", account_name: "ضريبة مدخلات", debit: vat },
    { account_code: method === "credit" ? "2000" : payment[0], account_name: method === "credit" ? "الموردون" : payment[1], credit: total }
  ]);
  return { id: id, purchase_no: invoice, total: total };
}
function createExpense(data) {
  const description = String(data.description || "").trim();
  if (!description) throw new Error("اكتب وصف المصروف.");
  const amount = number(data.amount, "المبلغ", 0.01);
  const method = ["cash", "card"].includes(data.payment_method) ? data.payment_method : "cash";
  const result = db.prepare("INSERT INTO expenses(description,category,amount,payment_method,created_at) VALUES(?,?,?,?,?)")
    .run(description, String(data.category || "عام").trim(), amount, method, now());
  const id = Number(result.lastInsertRowid);
  const payment = paymentAccount(method);
  postJournal("expense", id, "مصروف: " + description, [
    { account_code: "6000", account_name: "المصروفات التشغيلية", debit: amount },
    { account_code: payment[0], account_name: payment[1], credit: amount }
  ]);
  return { id: id };
}
async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2 * 1024 * 1024) throw new Error("حجم الطلب أكبر من الحد المسموح.");
  }
  if (!body) return {};
  try { return JSON.parse(body); } catch (_) { throw new Error("تعذر قراءة البيانات المرسلة."); }
}
function backupData() {
  const tables = ["settings", "accounts", "products", "sales", "sale_items", "purchases", "purchase_items", "expenses", "journal_entries", "journal_lines"];
  const out = { application: "صيدلية جسار للأدوية", schema_version: 1, exported_at: now(), data: {} };
  for (const table of tables) out.data[table] = db.prepare("SELECT * FROM " + table).all();
  return out;
}
function reportsData() {
  const totals = db.prepare("SELECT COALESCE(SUM(total),0) sales,COALESCE(SUM(cost_total),0) cost,COUNT(*) invoices FROM sales WHERE status='completed' AND substr(created_at,1,7)=substr(?,1,7)").get(now());
  const expenseTotal = db.prepare("SELECT COALESCE(SUM(amount),0) total FROM expenses WHERE substr(created_at,1,7)=substr(?,1,7)").get(now()).total;
  const top = db.prepare("SELECT product_name,SUM(qty) quantity,SUM(line_total) revenue FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE s.status='completed' AND substr(s.created_at,1,7)=substr(?,1,7) GROUP BY product_id,product_name ORDER BY quantity DESC LIMIT 8").all(now());
  return { month_sales: round(totals.sales), month_cost: round(totals.cost), month_profit: round(totals.sales - totals.cost - expenseTotal), month_expenses: round(expenseTotal), month_invoices: totals.invoices, top_products: top };
}
async function handleApi(req, res, url) {
  const method = req.method || "GET";
  const p = url.pathname;
  if (method === "GET" && p === "/api/health") return json(res, 200, { ok: true, application: "jassar-pharmacy" });
  if (method === "GET" && p === "/api/bootstrap") return json(res, 200, dashboardData());
  if (method === "GET" && p === "/api/reports") return json(res, 200, reportsData());
  if (method === "GET" && p === "/api/backup") {
    const filename = "jassar-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    return json(res, 200, backupData(), { "Content-Disposition": "attachment; filename=\"" + filename + "\"" });
  }
  if (method === "POST" && p === "/api/products") {
    const body = await readBody(req);
    const id = transaction(function() { return createProduct(body); });
    return json(res, 201, { id: id });
  }
  const productMatch = p.match(/^\/api\/products\/(\d+)$/);
  if (productMatch && method === "PUT") {
    const body = await readBody(req);
    transaction(function() { updateProduct(Number(productMatch[1]), body); });
    return json(res, 200, { ok: true });
  }
  const archiveMatch = p.match(/^\/api\/products\/(\d+)\/archive$/);
  if (archiveMatch && method === "POST") {
    const id = Number(archiveMatch[1]);
    const result = db.prepare("UPDATE products SET is_active=0,updated_at=? WHERE id=? AND is_active=1").run(now(), id);
    if (!result.changes) return json(res, 404, { error: "الصنف غير موجود." });
    return json(res, 200, { ok: true });
  }
  if (method === "POST" && p === "/api/sales") {
    const body = await readBody(req);
    const result = transaction(function() { return createSale(body); });
    return json(res, 201, result);
  }
  const saleMatch = p.match(/^\/api\/sales\/(\d+)$/);
  if (saleMatch && method === "GET") {
    const sale = db.prepare("SELECT * FROM sales WHERE id=?").get(Number(saleMatch[1]));
    if (!sale) return json(res, 404, { error: "الفاتورة غير موجودة." });
    sale.items = db.prepare("SELECT * FROM sale_items WHERE sale_id=?").all(sale.id);
    return json(res, 200, { sale: sale, settings: getSettings() });
  }
  const returnMatch = p.match(/^\/api\/sales\/(\d+)\/return$/);
  if (returnMatch && method === "POST") {
    const id = Number(returnMatch[1]);
    transaction(function() {
      const sale = db.prepare("SELECT * FROM sales WHERE id=? AND status='completed'").get(id);
      if (!sale) throw new Error("الفاتورة غير موجودة أو تم إرجاعها سابقًا.");
      const items = db.prepare("SELECT * FROM sale_items WHERE sale_id=?").all(id);
      for (const item of items) db.prepare("UPDATE products SET stock=stock+?,updated_at=? WHERE id=?").run(item.qty, now(), item.product_id);
      const oldLines = db.prepare("SELECT l.* FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_id WHERE j.ref_type='sale' AND j.ref_id=?").all(id);
      db.prepare("UPDATE sales SET status='returned' WHERE id=?").run(id);
      postJournal("sale_return", id, "إرجاع كامل للفاتورة " + sale.invoice_no, oldLines.map(function(line) {
        return { account_code: line.account_code, account_name: line.account_name, debit: line.credit, credit: line.debit };
      }));
    });
    return json(res, 200, { ok: true });
  }
  if (method === "POST" && p === "/api/purchases") {
    const body = await readBody(req);
    const result = transaction(function() { return createPurchase(body); });
    return json(res, 201, result);
  }
  if (method === "POST" && p === "/api/expenses") {
    const body = await readBody(req);
    const result = transaction(function() { return createExpense(body); });
    return json(res, 201, result);
  }
  if (method === "POST" && p === "/api/settings") {
    const body = await readBody(req);
    const allowed = ["pharmacy_name", "country", "currency", "vat_rate", "low_stock_default", "invoice_prefix", "phone", "address", "tax_number"];
    const values = {};
    for (const key of allowed) if (body[key] !== undefined) values[key] = String(body[key]).trim();
    if (values.vat_rate !== undefined && (!Number.isFinite(Number(values.vat_rate)) || Number(values.vat_rate) < 0 || Number(values.vat_rate) > 100)) throw new Error("نسبة الضريبة يجب أن تكون بين 0 و100.");
    if (values.low_stock_default !== undefined && (!Number.isFinite(Number(values.low_stock_default)) || Number(values.low_stock_default) < 0)) throw new Error("حد التنبيه غير صحيح.");
    transaction(function() {
      const stmt = db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
      for (const [key, value] of Object.entries(values)) stmt.run(key, value);
    });
    return json(res, 200, { ok: true, settings: getSettings() });
  }
  return json(res, 404, { error: "الصفحة المطلوبة غير موجودة." });
}

const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".webmanifest": "application/manifest+json; charset=utf-8", ".svg": "image/svg+xml" };
const server = http.createServer(async function(req, res) {
  const url = new URL(req.url, "http://127.0.0.1:" + PORT);
  if (url.pathname.startsWith("/api/")) {
    try { await handleApi(req, res, url); }
    catch (error) {
      console.error("API error:", error.message);
      json(res, 400, { error: error.message || "تعذر إتمام العملية." });
    }
    return;
  }
  const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(PUBLIC, requested);
  if (!file.startsWith(PUBLIC + path.sep) && file !== path.join(PUBLIC, "index.html")) return json(res, 403, { error: "ممنوع." });
  fs.readFile(file, function(error, content) {
    if (error) return json(res, 404, { error: "الملف غير موجود." });
    res.writeHead(200, {
      "Content-Type": mime[path.extname(file)] || "application/octet-stream",
      "Cache-Control": path.basename(file) === "index.html" ? "no-cache" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:"
    });
    res.end(content);
  });
});
server.listen(PORT, "127.0.0.1", function() {
  console.log("صيدلية جسار للأدوية تعمل محليًا: http://127.0.0.1:" + PORT);
  console.log("البيانات تحفظ في مجلد data. أوقف الخادم بـ Ctrl+C.");
});
process.on("SIGINT", function() { db.close(); process.exit(0); });
