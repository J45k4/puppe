import { Database } from "bun:sqlite";
import { Codex, type Thread, type ThreadOptions } from "@openai/codex-sdk";
import { Telegraf } from "telegraf";
import { message } from "telegraf/filters";

const PORT = Number(Bun.env.PORT ?? "3000");
const DB_PATH = Bun.env.DB_PATH ?? "puppyrestaurant.db";
const TELEGRAM_BOT_TOKEN = Bun.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_WEBHOOK_PATH = Bun.env.TELEGRAM_WEBHOOK_PATH ?? "/telegram/webhook";
const TELEGRAM_WEBHOOK_SECRET = Bun.env.TELEGRAM_WEBHOOK_SECRET;
const TELEGRAM_MODE = Bun.env.TELEGRAM_MODE ?? "polling";

const CODEX_API_KEY = Bun.env.CODEX_API_KEY ?? Bun.env.OPENAI_API_KEY;
const CODEX_BASE_URL = Bun.env.CODEX_BASE_URL;
const CODEX_MODEL = Bun.env.CODEX_MODEL;

const SUNDAY_HOUR = Number(Bun.env.SUNDAY_HOUR ?? "9");
const SUNDAY_MINUTE = Number(Bun.env.SUNDAY_MINUTE ?? "0");

const MANAGER_NAME = "Puppe the manager";
const MENU_PAGE_PATH = "menu.html";
const SHOPPING_PAGE_PATH = "shoppinglist.html";
const INSTRUCTIONS_PAGE_PATH = "instructions.html";

type FeedbackInput = {
  name?: string;
  email?: string;
  message?: string;
};

type MenuItemPlan = {
  name: string;
  description: string;
  ingredients: string[];
  instructions: string[];
};

type MenuDayPlan = {
  day: string;
  items: MenuItemPlan[];
};

type MenuPlan = {
  week_start_date: string;
  title: string;
  overview: string;
  days: MenuDayPlan[];
};

type TelegramAgentResult = {
  reply: string;
  feedback_summary: string;
  memory_note: string;
  needs_menu_change: boolean;
  menu_change_request: string;
};

const dayOrder: Record<string, number> = {
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
  Sunday: 7,
};

const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS feedbacks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    email TEXT,
    message TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'web',
    telegram_user_id INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id INTEGER NOT NULL UNIQUE,
    telegram_username TEXT,
    display_name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS telegram_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS menus (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    week_start_date TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    overview TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS menu_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    menu_id INTEGER NOT NULL,
    day_of_week TEXT NOT NULL,
    item_name TEXT NOT NULL,
    description TEXT NOT NULL,
    FOREIGN KEY(menu_id) REFERENCES menus(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS shopping_list_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    menu_id INTEGER NOT NULL,
    ingredient TEXT NOT NULL,
    FOREIGN KEY(menu_id) REFERENCES menus(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS instructions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    menu_item_id INTEGER NOT NULL,
    step_order INTEGER NOT NULL,
    step_text TEXT NOT NULL,
    FOREIGN KEY(menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL,
    memory_key TEXT NOT NULL,
    memory_value TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_owner_key
    ON memories(owner, memory_key);
`);

function ensureFeedbacksColumns(): void {
  const columns = db
    .query(`PRAGMA table_info(feedbacks);`)
    .all() as Array<{ name: string }>;
  const names = new Set(columns.map((col) => col.name));

  if (!names.has("source")) {
    db.exec(
      `ALTER TABLE feedbacks ADD COLUMN source TEXT NOT NULL DEFAULT 'web';`,
    );
  }

  if (!names.has("telegram_user_id")) {
    db.exec(`ALTER TABLE feedbacks ADD COLUMN telegram_user_id INTEGER;`);
  }
}

ensureFeedbacksColumns();

const insertFeedback = db.prepare(`
  INSERT INTO feedbacks (name, email, message, source, telegram_user_id)
  VALUES (?, ?, ?, ?, ?);
`);

const upsertCustomer = db.prepare(`
  INSERT INTO customers (telegram_user_id, telegram_username, display_name)
  VALUES (?, ?, ?)
  ON CONFLICT(telegram_user_id) DO UPDATE SET
    telegram_username = excluded.telegram_username,
    display_name = excluded.display_name,
    updated_at = CURRENT_TIMESTAMP;
`);

const insertTelegramMessage = db.prepare(`
  INSERT INTO telegram_messages (telegram_user_id, role, message)
  VALUES (?, ?, ?);
`);

const upsertMemory = db.prepare(`
  INSERT INTO memories (owner, memory_key, memory_value)
  VALUES (?, ?, ?)
  ON CONFLICT(owner, memory_key) DO UPDATE SET
    memory_value = excluded.memory_value,
    updated_at = CURRENT_TIMESTAMP;
`);

const getLatestMenu = db.query(`
  SELECT id, week_start_date, title, overview
  FROM menus
  ORDER BY week_start_date DESC
  LIMIT 1;
`);

const getMenuItemsByMenuId = db.query(`
  SELECT id, day_of_week, item_name, description
  FROM menu_items
  WHERE menu_id = ?
  ORDER BY CASE day_of_week
    WHEN 'Monday' THEN 1
    WHEN 'Tuesday' THEN 2
    WHEN 'Wednesday' THEN 3
    WHEN 'Thursday' THEN 4
    WHEN 'Friday' THEN 5
    WHEN 'Saturday' THEN 6
    WHEN 'Sunday' THEN 7
    ELSE 99
  END, id ASC;
`);

const getShoppingByMenuId = db.query(`
  SELECT ingredient
  FROM shopping_list_items
  WHERE menu_id = ?
  ORDER BY ingredient ASC;
`);

const getInstructionsByMenuId = db.query(`
  SELECT mi.day_of_week, mi.item_name, i.step_order, i.step_text
  FROM instructions i
  JOIN menu_items mi ON mi.id = i.menu_item_id
  WHERE mi.menu_id = ?
  ORDER BY CASE mi.day_of_week
    WHEN 'Monday' THEN 1
    WHEN 'Tuesday' THEN 2
    WHEN 'Wednesday' THEN 3
    WHEN 'Thursday' THEN 4
    WHEN 'Friday' THEN 5
    WHEN 'Saturday' THEN 6
    WHEN 'Sunday' THEN 7
    ELSE 99
  END, mi.id ASC, i.step_order ASC;
`);

const deleteMenuChildren = db.prepare(`
  DELETE FROM menu_items WHERE menu_id = ?;
`);

const deleteShoppingByMenu = db.prepare(`
  DELETE FROM shopping_list_items WHERE menu_id = ?;
`);

const deleteMenuByWeek = db.prepare(`
  DELETE FROM menus WHERE week_start_date = ?;
`);

const insertMenu = db.prepare(`
  INSERT INTO menus (week_start_date, title, overview)
  VALUES (?, ?, ?);
`);

const insertMenuItem = db.prepare(`
  INSERT INTO menu_items (menu_id, day_of_week, item_name, description)
  VALUES (?, ?, ?, ?);
`);

const insertShopping = db.prepare(`
  INSERT INTO shopping_list_items (menu_id, ingredient)
  VALUES (?, ?);
`);

const insertInstruction = db.prepare(`
  INSERT INTO instructions (menu_item_id, step_order, step_text)
  VALUES (?, ?, ?);
`);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function getThreadOptions(): ThreadOptions {
  const options: ThreadOptions = {
    approvalPolicy: "never",
    sandboxMode: "workspace-write",
    skipGitRepoCheck: true,
  };
  if (CODEX_MODEL) {
    options.model = CODEX_MODEL;
  }
  return options;
}

const codex =
  CODEX_API_KEY || CODEX_BASE_URL
    ? new Codex({
        apiKey: CODEX_API_KEY,
        baseUrl: CODEX_BASE_URL,
      })
    : new Codex();

const managerThread = codex ? codex.startThread(getThreadOptions()) : null;
const telegramThreads = new Map<number, Thread>();

function getOrCreateTelegramThread(chatId: number): Thread | null {
  if (!codex) {
    return null;
  }
  const existing = telegramThreads.get(chatId);
  if (existing) {
    return existing;
  }
  const thread = codex.startThread(getThreadOptions());
  telegramThreads.set(chatId, thread);
  return thread;
}

function getNextSundayRunAt(hour: number, minute: number): Date {
  const now = new Date();
  const next = new Date(now);
  const daysUntilSunday = (7 - now.getDay()) % 7;
  next.setDate(now.getDate() + daysUntilSunday);
  next.setHours(hour, minute, 0, 0);
  if (next <= now) {
    next.setDate(next.getDate() + 7);
  }
  return next;
}

function getNextWeekStartDate(now = new Date()): string {
  const date = new Date(now);
  const day = date.getDay();
  const daysUntilNextMonday = day === 0 ? 1 : 8 - day;
  date.setDate(date.getDate() + daysUntilNextMonday);
  date.setHours(0, 0, 0, 0);
  return date.toISOString().slice(0, 10);
}

function normalizeDay(day: string): string {
  const cleaned = day.trim().toLowerCase();
  const lookup: Record<string, string> = {
    monday: "Monday",
    tuesday: "Tuesday",
    wednesday: "Wednesday",
    thursday: "Thursday",
    friday: "Friday",
    saturday: "Saturday",
    sunday: "Sunday",
  };
  return lookup[cleaned] ?? day;
}

function normalizeMenuPlan(rawPlan: MenuPlan, requestedWeek: string): MenuPlan {
  const days: MenuDayPlan[] = (rawPlan.days ?? [])
    .map((day) => ({
      day: normalizeDay(day.day),
      items: (day.items ?? []).map((item) => ({
        name: item.name?.trim() || "Chef special",
        description: item.description?.trim() || "Prepared with care.",
        ingredients: (item.ingredients ?? []).map((i) => i.trim()).filter(Boolean),
        instructions: (item.instructions ?? []).map((i) => i.trim()).filter(Boolean),
      })),
    }))
    .filter((day) => day.items.length > 0)
    .sort((a, b) => (dayOrder[a.day] ?? 99) - (dayOrder[b.day] ?? 99));

  return {
    week_start_date: requestedWeek,
    title: rawPlan.title?.trim() || `Puppy Menu ${requestedWeek}`,
    overview: rawPlan.overview?.trim() || "Fresh weekly meals for happy customers.",
    days,
  };
}

function parseManagerJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function saveMenuPlan(plan: MenuPlan): number {
  const runInTransaction = db.transaction((menu: MenuPlan) => {
    const existing = db
      .query(`SELECT id FROM menus WHERE week_start_date = ? LIMIT 1`)
      .get(menu.week_start_date) as { id: number } | null;

    if (existing) {
      deleteShoppingByMenu.run(existing.id);
      deleteMenuChildren.run(existing.id);
      deleteMenuByWeek.run(menu.week_start_date);
    }

    const menuInsert = insertMenu.run(
      menu.week_start_date,
      menu.title,
      menu.overview,
    );
    const menuId = Number(menuInsert.lastInsertRowid);

    const uniqueIngredients = new Set<string>();
    for (const day of menu.days) {
      for (const item of day.items) {
        const itemInsert = insertMenuItem.run(
          menuId,
          day.day,
          item.name,
          item.description,
        );
        const menuItemId = Number(itemInsert.lastInsertRowid);

        for (const ingredient of item.ingredients) {
          uniqueIngredients.add(ingredient);
        }

        item.instructions.forEach((step, index) => {
          insertInstruction.run(menuItemId, index + 1, step);
        });
      }
    }

    for (const ingredient of Array.from(uniqueIngredients).sort()) {
      insertShopping.run(menuId, ingredient);
    }

    return menuId;
  });

  return runInTransaction(plan);
}

async function renderPagesFromLatestMenu(): Promise<void> {
  const menu = getLatestMenu.get() as
    | { id: number; week_start_date: string; title: string; overview: string }
    | null;

  const baseStyles = `
<style>
:root {
  --bg: #f4f1ea;
  --card: #fffaf2;
  --text: #2a1e12;
  --accent: #c96a2c;
  --border: #e7d8c3;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: "Avenir Next", "Trebuchet MS", sans-serif;
  background: radial-gradient(circle at 10% 10%, #fff7e8 0%, var(--bg) 55%);
  color: var(--text);
}
main {
  max-width: 900px;
  margin: 0 auto;
  padding: 28px 16px 40px;
}
h1 { margin: 0 0 12px; font-size: 2rem; }
h2 { margin: 20px 0 8px; font-size: 1.2rem; color: var(--accent); }
.card {
  border: 1px solid var(--border);
  background: var(--card);
  border-radius: 14px;
  padding: 14px;
  margin: 12px 0;
}
ul, ol { padding-left: 20px; }
.nav { margin-bottom: 18px; }
.nav a { margin-right: 14px; color: var(--accent); text-decoration: none; font-weight: 600; }
.small { color: #684d34; font-size: 0.95rem; }
</style>`;

  const nav = `<div class="nav"><a href="/menu">Menu</a><a href="/shoppinglist">Shopping List</a><a href="/instructions">Instructions</a></div>`;

  if (!menu) {
    const empty = `<!doctype html><html><head><meta charset="utf-8"><title>Puppy Restaurant</title>${baseStyles}</head><body><main>${nav}<h1>Puppy Restaurant</h1><p>No menu available yet.</p></main></body></html>`;
    await Bun.write(MENU_PAGE_PATH, empty);
    await Bun.write(SHOPPING_PAGE_PATH, empty);
    await Bun.write(INSTRUCTIONS_PAGE_PATH, empty);
    return;
  }

  const items = getMenuItemsByMenuId.all(menu.id) as Array<{
    id: number;
    day_of_week: string;
    item_name: string;
    description: string;
  }>;
  const shopping = getShoppingByMenuId.all(menu.id) as Array<{ ingredient: string }>;
  const instructions = getInstructionsByMenuId.all(menu.id) as Array<{
    day_of_week: string;
    item_name: string;
    step_order: number;
    step_text: string;
  }>;

  const menuGrouped = new Map<string, Array<{ item_name: string; description: string }>>();
  for (const item of items) {
    const arr = menuGrouped.get(item.day_of_week) ?? [];
    arr.push({ item_name: item.item_name, description: item.description });
    menuGrouped.set(item.day_of_week, arr);
  }

  let menuHtml = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(menu.title)}</title>${baseStyles}</head><body><main>${nav}<h1>${escapeHtml(menu.title)}</h1><p class="small">Week starting ${escapeHtml(menu.week_start_date)}</p><p>${escapeHtml(menu.overview)}</p>`;
  for (const day of Object.keys(dayOrder)) {
    const list = menuGrouped.get(day);
    if (!list?.length) continue;
    menuHtml += `<section class="card"><h2>${escapeHtml(day)}</h2><ul>`;
    for (const item of list) {
      menuHtml += `<li><strong>${escapeHtml(item.item_name)}</strong> - ${escapeHtml(item.description)}</li>`;
    }
    menuHtml += `</ul></section>`;
  }
  menuHtml += `</main></body></html>`;

  const shoppingHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Shopping List</title>${baseStyles}</head><body><main>${nav}<h1>Shopping List</h1><p class="small">Week starting ${escapeHtml(menu.week_start_date)}</p><div class="card"><ul>${shopping
    .map((row) => `<li>${escapeHtml(row.ingredient)}</li>`)
    .join("")}</ul></div></main></body></html>`;

  const instructionMap = new Map<string, string[]>();
  for (const row of instructions) {
    const key = `${row.day_of_week}::${row.item_name}`;
    const steps = instructionMap.get(key) ?? [];
    steps.push(`${row.step_order}. ${row.step_text}`);
    instructionMap.set(key, steps);
  }

  let instructionsHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Kitchen Instructions</title>${baseStyles}</head><body><main>${nav}<h1>PuppyChef Instructions</h1><p class="small">Week starting ${escapeHtml(menu.week_start_date)}</p>`;
  for (const [key, steps] of instructionMap.entries()) {
    const [day, item] = key.split("::");
    const dayText = day ?? "Day";
    const itemText = item ?? "Item";
    instructionsHtml += `<section class="card"><h2>${escapeHtml(dayText)} - ${escapeHtml(itemText)}</h2><ol>${steps
      .map((s) => `<li>${escapeHtml(s.replace(/^\d+\.\s*/, ""))}</li>`)
      .join("")}</ol></section>`;
  }
  instructionsHtml += `</main></body></html>`;

  await Bun.write(MENU_PAGE_PATH, menuHtml);
  await Bun.write(SHOPPING_PAGE_PATH, shoppingHtml);
  await Bun.write(INSTRUCTIONS_PAGE_PATH, instructionsHtml);
}

const menuPlanSchema = {
  type: "object",
  additionalProperties: false,
  required: ["week_start_date", "title", "overview", "days"],
  properties: {
    week_start_date: { type: "string" },
    title: { type: "string" },
    overview: { type: "string" },
    days: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["day", "items"],
        properties: {
          day: { type: "string" },
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "description", "ingredients", "instructions"],
              properties: {
                name: { type: "string" },
                description: { type: "string" },
                ingredients: { type: "array", items: { type: "string" } },
                instructions: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
      },
    },
  },
} as const;

async function createOrUpdateWeeklyMenu(
  reason: string,
  requestedWeekStart = getNextWeekStartDate(),
): Promise<{ success: boolean; note: string }> {
  if (!managerThread) {
    return { success: false, note: "Codex manager is not configured (CODEX_API_KEY missing)." };
  }

  const memories = db
    .query(`SELECT memory_key, memory_value FROM memories WHERE owner = ? ORDER BY updated_at DESC LIMIT 10`)
    .all(MANAGER_NAME) as Array<{ memory_key: string; memory_value: string }>;

  const memoryBlock = memories.length
    ? memories
        .map((m) => `- ${m.memory_key}: ${m.memory_value}`)
        .join("\n")
    : "- No prior memory notes.";

  const prompt = [
    `You are ${MANAGER_NAME} for PuppyRestaurant.`,
    `Create or update a practical weekly menu for customers and kitchen staff.`,
    `Target week_start_date must be ${requestedWeekStart}.`,
    `Reason/context: ${reason}`,
    `Use customer happiness as top priority and include menu item ingredients and clear instructions.`,
    `Known memories:\n${memoryBlock}`,
    `Return only JSON matching the schema.`,
  ].join("\n\n");

  const turn = await managerThread.run(prompt, { outputSchema: menuPlanSchema });
  const parsed = parseManagerJson<MenuPlan>(turn.finalResponse);
  if (!parsed) {
    return { success: false, note: "Codex returned invalid menu JSON." };
  }

  const normalized = normalizeMenuPlan(parsed, requestedWeekStart);
  const menuId = saveMenuPlan(normalized);

  upsertMemory.run(
    MANAGER_NAME,
    `menu-${requestedWeekStart}`,
    `${normalized.title} (${normalized.days.reduce((acc, d) => acc + d.items.length, 0)} items)`,
  );

  await renderPagesFromLatestMenu();
  return {
    success: true,
    note: `Menu saved for week ${requestedWeekStart} (menu id ${menuId}).`,
  };
}

const telegramSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "reply",
    "feedback_summary",
    "memory_note",
    "needs_menu_change",
    "menu_change_request",
  ],
  properties: {
    reply: { type: "string" },
    feedback_summary: { type: "string" },
    memory_note: { type: "string" },
    needs_menu_change: { type: "boolean" },
    menu_change_request: { type: "string" },
  },
} as const;

function getLatestMenuSummary(): string {
  const menu = getLatestMenu.get() as
    | { id: number; week_start_date: string; title: string; overview: string }
    | null;
  if (!menu) {
    return "No menu exists yet.";
  }

  const items = getMenuItemsByMenuId.all(menu.id) as Array<{
    day_of_week: string;
    item_name: string;
    description: string;
  }>;

  const byDay = new Map<string, string[]>();
  for (const item of items) {
    const arr = byDay.get(item.day_of_week) ?? [];
    arr.push(`${item.item_name} (${item.description})`);
    byDay.set(item.day_of_week, arr);
  }

  const lines: string[] = [
    `Current menu: ${menu.title}`,
    `Week start: ${menu.week_start_date}`,
    `Overview: ${menu.overview}`,
  ];

  for (const day of Object.keys(dayOrder)) {
    const arr = byDay.get(day);
    if (!arr?.length) continue;
    lines.push(`${day}: ${arr.join(", ")}`);
  }

  return lines.join("\n");
}

async function processTelegramMessage(
  chatId: number,
  displayName: string,
  userMessage: string,
): Promise<TelegramAgentResult> {
  const thread = getOrCreateTelegramThread(chatId);
  if (!thread) {
    return {
      reply: "Codex manager is not configured on the server.",
      feedback_summary: userMessage,
      memory_note: "",
      needs_menu_change: false,
      menu_change_request: "",
    };
  }

  const recentMessages = db
    .query(`
      SELECT role, message
      FROM telegram_messages
      WHERE telegram_user_id = ?
      ORDER BY id DESC
      LIMIT 8
    `)
    .all(chatId) as Array<{ role: string; message: string }>;

  const historyText = recentMessages
    .reverse()
    .map((m) => `${m.role}: ${m.message}`)
    .join("\n");

  const prompt = [
    `You are ${MANAGER_NAME}. You manage PuppyRestaurant and your mission is customer happiness.`,
    `Customer info: ${displayName} (telegram id ${chatId}).`,
    `Store useful long-term facts in 'memory_note'.`,
    `If customer asks for menu/day/item changes, set needs_menu_change=true and write clear instructions in menu_change_request.`,
    `Current menu:\n${getLatestMenuSummary()}`,
    `Recent conversation:\n${historyText || "(none)"}`,
    `Customer message: ${userMessage}`,
    `Return JSON only with schema fields.`,
  ].join("\n\n");

  const turn = await thread.run(prompt, { outputSchema: telegramSchema });
  const parsed = parseManagerJson<TelegramAgentResult>(turn.finalResponse);

  if (!parsed) {
    return {
      reply: "I could not process that cleanly. Please try again.",
      feedback_summary: userMessage,
      memory_note: "",
      needs_menu_change: false,
      menu_change_request: "",
    };
  }

  return {
    reply: parsed.reply?.trim() || "Thanks for the feedback.",
    feedback_summary: parsed.feedback_summary?.trim() || userMessage,
    memory_note: parsed.memory_note?.trim() || "",
    needs_menu_change: Boolean(parsed.needs_menu_change),
    menu_change_request: parsed.menu_change_request?.trim() || "",
  };
}

async function scheduleSundayMenuGeneration(): Promise<void> {
  const nextRun = getNextSundayRunAt(SUNDAY_HOUR, SUNDAY_MINUTE);
  const delayMs = nextRun.getTime() - Date.now();
  console.log(
    `[scheduler] Next Sunday wake-up for ${MANAGER_NAME}: ${nextRun.toISOString()}`,
  );

  setTimeout(async () => {
    try {
      const result = await createOrUpdateWeeklyMenu(
        `Scheduled Sunday planning by ${MANAGER_NAME}`,
      );
      console.log(`[scheduler] ${result.note}`);
    } catch (error) {
      console.error("[scheduler] Weekly menu generation failed:", error);
    } finally {
      void scheduleSundayMenuGeneration();
    }
  }, delayMs);
}

const telegramBot = TELEGRAM_BOT_TOKEN
  ? new Telegraf(TELEGRAM_BOT_TOKEN)
  : null;

if (telegramBot) {
  console.log("[telegram] Bot initialized, setting up handlers.");
  telegramBot.on(message("text"), async (ctx) => {
    const chatId = ctx.chat.id;
    const user = ctx.from;
    const displayName = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || `user-${chatId}`;
    const userMessage = ctx.message.text.trim();
    console.log(`[telegram] Received message from ${displayName} (${chatId}): ${userMessage}`); 
    if (!userMessage) {
      await ctx.reply("Please send a non-empty message.");
      return;
    }

    upsertCustomer.run(chatId, user.username ?? null, displayName);
    insertTelegramMessage.run(chatId, "user", userMessage);

    const result = await processTelegramMessage(chatId, displayName, userMessage);

    insertFeedback.run(displayName, null, result.feedback_summary, "telegram", chatId);

    if (result.memory_note) {
      upsertMemory.run(MANAGER_NAME, `customer-${chatId}`, result.memory_note);
    }

    let reply = result.reply;
    if (result.needs_menu_change && result.menu_change_request) {
      const nextWeek = getNextWeekStartDate();
      const menuResult = await createOrUpdateWeeklyMenu(
        `Customer ${displayName} requested: ${result.menu_change_request}`,
        nextWeek,
      );
      reply = `${reply}\n\nMenu update: ${menuResult.note}`;
    }

    insertTelegramMessage.run(chatId, "assistant", reply);
    await ctx.reply(reply.slice(0, 3500));
  });

  if (TELEGRAM_MODE === "polling") {
    void telegramBot
      .launch({ dropPendingUpdates: false })
      .then(() => {
        console.log("[telegram] Polling mode is active.");
      })
      .catch((error) => {
        console.error("[telegram] Failed to start polling:", error);
      });
  }
}

await renderPagesFromLatestMenu();
void scheduleSundayMenuGeneration();

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, manager: MANAGER_NAME });
    }

    if (req.method === "GET" && url.pathname === "/") {
      return new Response(
        `<html><body><h1>PuppyRestaurant</h1><ul><li><a href=\"/menu\">Menu</a></li><li><a href=\"/shoppinglist\">Shopping List</a></li><li><a href=\"/instructions\">Instructions</a></li></ul></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    if (req.method === "GET" && url.pathname === "/menu") {
      return new Response(Bun.file(MENU_PAGE_PATH), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "GET" && url.pathname === "/shoppinglist") {
      return new Response(Bun.file(SHOPPING_PAGE_PATH), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "GET" && url.pathname === "/instructions") {
      return new Response(Bun.file(INSTRUCTIONS_PAGE_PATH), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "POST" && url.pathname === "/menu/regenerate") {
      const body = (await req.json().catch(() => ({}))) as { reason?: string; week_start_date?: string };
      const reason = body.reason?.trim() || "Manual regeneration request";
      const requestedWeek = body.week_start_date?.trim() || getNextWeekStartDate();
      const result = await createOrUpdateWeeklyMenu(reason, requestedWeek);
      return json(result, result.success ? 200 : 500);
    }

    if (
      req.method === "POST" &&
      url.pathname === TELEGRAM_WEBHOOK_PATH &&
      TELEGRAM_MODE === "webhook"
    ) {
      if (!telegramBot) {
        return json(
          { error: "Telegram bot is not configured. Set TELEGRAM_BOT_TOKEN." },
          503,
        );
      }

      if (TELEGRAM_WEBHOOK_SECRET) {
        const secret = req.headers.get("x-telegram-bot-api-secret-token");
        if (secret !== TELEGRAM_WEBHOOK_SECRET) {
          return json({ error: "Unauthorized webhook request." }, 401);
        }
      }

      const update = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!update) {
        return json({ error: "Invalid Telegram update payload." }, 400);
      }

      void telegramBot
        .handleUpdate(update as unknown as Parameters<typeof telegramBot.handleUpdate>[0])
        .catch((error) => {
          console.error("[telegram] Failed to process update:", error);
        });

      return new Response("ok");
    }

    if (req.method === "POST" && url.pathname === "/feedback") {
      const body = (await req.json().catch(() => null)) as FeedbackInput | null;
      if (!body) {
        return json({ error: "Invalid JSON body." }, 400);
      }

      const name = body.name?.trim() || null;
      const email = body.email?.trim() || null;
      const message = body.message?.trim();
      if (!message) {
        return json({ error: "Field 'message' is required." }, 400);
      }

      const result = insertFeedback.run(name, email, message, "web", null);
      return json({ ok: true, id: Number(result.lastInsertRowid) }, 201);
    }

    return json({ error: "Not found" }, 404);
  },
});

console.log(`Server running on http://localhost:${PORT}`);
console.log(`Manager online: ${MANAGER_NAME}`);
if (telegramBot) {
  if (TELEGRAM_MODE === "webhook") {
    console.log(`[telegram] Webhook route enabled at ${TELEGRAM_WEBHOOK_PATH}`);
  } else {
    console.log("[telegram] Running in polling mode.");
  }
} else {
  console.log("[telegram] TELEGRAM_BOT_TOKEN is not set; bot is disabled.");
}
