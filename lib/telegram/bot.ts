import { and, asc, count, desc, eq, inArray, not } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { players, ratingHistory, registrations, tournaments, type Tournament } from "@/lib/db/schema";
import { setRegistrationStatus } from "@/lib/registrations/set-status";
import { createRegistration } from "@/lib/registrations/create";
import { normalizePhone } from "@/lib/phone";
import {
  answerCallbackQuery,
  configureMiniAppMenu,
  editMessageText,
  getTelegramUpdates,
  miniAppUrl,
  sendTelegramMessage,
  type TelegramInlineKeyboardButton,
  type TelegramUpdate,
} from "./client";
import {
  buildAdminCancelledMessage,
  buildAdminNewRegistrationMessage,
  buildAdminSearchResultsMessage,
  buildApplicationSummaryMessage,
  buildHelpMessage,
  buildMyRegistrationsMessage,
  buildNextTournamentMessage,
  buildParticipantsListMessage,
  buildRegisteredMessage,
  escapeHtml,
  formatDateOnly,
  formatTimeOnly,
  ADMIN_MENU_BUTTONS,
  ADMIN_MENU_LABELS,
  MAIN_MENU_KEYBOARD,
  MENU_LABELS,
} from "./messages";

// Telegram caps message text at 4096 characters — a roster of ~60 players
// each with a name/phone/handle can get close to that, so long messages
// get split at line boundaries instead of failing outright.
const TELEGRAM_MESSAGE_LIMIT = 3500;

async function sendPossiblyLongMessage(
  chatId: number,
  text: string,
  options?: { replyKeyboard?: string[][]; buttons?: TelegramInlineKeyboardButton[][] },
) {
  if (text.length <= TELEGRAM_MESSAGE_LIMIT) {
    await sendTelegramMessage(chatId, text, options);
    return;
  }
  const lines = text.split("\n");
  const chunks: string[] = [];
  let chunk = "";
  for (const line of lines) {
    const next = chunk ? `${chunk}\n${line}` : line;
    if (next.length > TELEGRAM_MESSAGE_LIMIT) {
      if (chunk) chunks.push(chunk);
      chunk = line;
    } else {
      chunk = next;
    }
  }
  if (chunk) chunks.push(chunk);
  for (let i = 0; i < chunks.length; i++) {
    await sendTelegramMessage(chatId, chunks[i], i === chunks.length - 1 ? options : undefined);
  }
}

// --- helpers -----------------------------------------------------------

async function getNextTournament(): Promise<Tournament | null> {
  const [tournament] = await db
    .select()
    .from(tournaments)
    .where(and(not(eq(tournaments.status, "completed")), eq(tournaments.isHidden, false)))
    .orderBy(asc(tournaments.startsAt))
    .limit(1);
  return tournament ?? null;
}

function tournamentButtonLabel(t: Tournament) {
  return `${t.title} — ${formatDateOnly(t.startsAt)} ${formatTimeOnly(t.startsAt)}`;
}

// Every non-finished, publicly visible tournament, soonest first — the
// pool a player can pick from when applying (capped well above anything
// this club would realistically ever have scheduled at once).
async function listApplicableTournaments(): Promise<Tournament[]> {
  return db
    .select()
    .from(tournaments)
    .where(and(not(eq(tournaments.status, "completed")), eq(tournaments.isHidden, false)))
    .orderBy(asc(tournaments.startsAt))
    .limit(20);
}

async function buildCancelButtons(rows: { id: number; tournamentId: number }[]) {
  return Promise.all(
    rows.map(async (r) => {
      const [tournament] = await db
        .select()
        .from(tournaments)
        .where(eq(tournaments.id, r.tournamentId))
        .limit(1);
      return [
        { text: `❌ Отменить: ${tournament?.title ?? `заявка #${r.id}`}`, callback_data: `cancel:${r.id}` },
      ];
    }),
  );
}

// Search results can span several different players in the same
// tournament, so (unlike buildCancelButtons, used where every row already
// belongs to a different tournament) each button needs the player's name
// too, and cancellation is authorized by chat (admin chat only) rather
// than by the registration's own telegramChatId.
async function buildAdminCancelButtons(rows: { id: number; name: string; tournamentId: number }[]) {
  return Promise.all(
    rows.map(async (r) => {
      const [tournament] = await db
        .select()
        .from(tournaments)
        .where(eq(tournaments.id, r.tournamentId))
        .limit(1);
      return [
        {
          text: `❌ ${r.name} — ${tournament?.title ?? `#${r.tournamentId}`}`,
          callback_data: `admin_cancel:${r.id}`,
        },
      ];
    }),
  );
}

// SQLite's LIKE only case-folds ASCII, so a plain SQL query would miss
// "сурен" matching "Сурен" — filtering in JS with .toLowerCase() handles
// Cyrillic correctly, and the registrations table is small enough that
// pulling all active rows first is not a real cost.
function matchesSearchQuery(
  r: { name: string; phone: string; telegramUsername: string | null; telegramChatId: string | null },
  rawQuery: string,
) {
  const q = rawQuery.trim().toLowerCase().replace(/^@/, "");
  if (!q) return false;
  if (r.name.toLowerCase().includes(q)) return true;
  if (r.phone.toLowerCase().includes(q)) return true;
  if (r.telegramUsername && r.telegramUsername.toLowerCase().includes(q)) return true;

  const digitsQ = rawQuery.replace(/\D/g, "");
  if (digitsQ.length >= 4) {
    if (normalizePhone(r.phone).includes(normalizePhone(rawQuery))) return true;
    if (r.telegramChatId && r.telegramChatId.includes(digitsQ)) return true;
  }
  return false;
}

async function getSpotsLeft(tournament: Tournament): Promise<number | null> {
  if (tournament.maxPlayers == null) return null;
  const [{ value: takenCount }] = await db
    .select({ value: count() })
    .from(registrations)
    .where(
      and(
        eq(registrations.tournamentId, tournament.id),
        inArray(registrations.status, ["approved", "playing", "eliminated"]),
      ),
    );
  return tournament.maxPlayers - takenCount;
}

// --- multi-step "Подать заявку" conversation ----------------------------

interface PendingApplication {
  step: "name" | "phone" | "consent";
  tournamentId: number;
  name?: string;
  phone?: string;
  summaryMessageId?: number;
}

// Kept in memory only — if the server restarts mid-conversation the user
// just needs to tap "✍️ Подать заявку" again, which is an acceptable
// trade-off for not needing a DB table just to track a few in-flight steps.
const pendingApplications = new Map<number, PendingApplication>();

const ABORT_BUTTON = [[{ text: "Отмена", callback_data: "apply_abort" }]];

async function startApplication(chatId: number, tournamentId?: number, skipReuse = false) {
  const tournament = tournamentId
    ? await db.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1).then((r) => r[0])
    : await getNextTournament();
  if (!tournament || tournament.isHidden || tournament.status === "completed") {
    await sendTelegramMessage(
      chatId,
      tournamentId ? "Этот турнир больше недоступен." : "Сейчас нет турниров, на которые можно записаться.",
    );
    return;
  }

  // Returning applicants shouldn't have to retype name/phone every time —
  // reuse whatever they gave on their most recent application, if any.
  const [previous] = skipReuse
    ? []
    : await db
        .select({ name: registrations.name, phone: registrations.phone })
        .from(registrations)
        .where(eq(registrations.telegramChatId, String(chatId)))
        .orderBy(desc(registrations.createdAt))
        .limit(1);

  if (previous) {
    pendingApplications.set(chatId, {
      step: "consent",
      tournamentId: tournament.id,
      name: previous.name,
      phone: previous.phone,
    });
    const summary = await sendTelegramMessage(
      chatId,
      buildApplicationSummaryMessage({ name: previous.name, phone: previous.phone, tournament }),
      {
        buttons: [
          [{ text: "✅ Отправить заявку", callback_data: "apply_confirm" }],
          [{ text: "✏️ Указать другие данные", callback_data: "apply_restart" }],
          [{ text: "Отмена", callback_data: "apply_abort" }],
        ],
      },
    );
    const pending = pendingApplications.get(chatId);
    if (pending) pending.summaryMessageId = summary?.message_id;
    return;
  }

  pendingApplications.set(chatId, { step: "name", tournamentId: tournament.id });
  await sendTelegramMessage(chatId, "Шаг 1 из 3 · Как вас зовут?\nВведите имя или игровой ник (2–80 символов).", { buttons: ABORT_BUTTON });
}

// Entry point for "✍️ Подать заявку" — shows a tournament picker rather
// than assuming the nearest one, since there's often more than one
// upcoming tournament to choose from. Skips straight to startApplication
// when there's only one, so picking one out of one isn't a wasted tap.
async function handleApplyMenu(chatId: number) {
  const list = await listApplicableTournaments();
  if (list.length === 0) {
    await sendTelegramMessage(chatId, "Сейчас нет турниров, на которые можно записаться.", {
      replyKeyboard: MAIN_MENU_KEYBOARD,
    });
    return;
  }
  if (miniAppUrl()) {
    await sendTelegramMessage(chatId, list.length === 1
      ? "Откройте турнир и отправьте заявку в приложении клуба."
      : "Выберите турнир — заявка откроется в приложении клуба.", {
      buttons: list.map((t) => [{ text: tournamentButtonLabel(t), web_app: { url: miniAppUrl(t.id)! } }]),
    });
    return;
  }
  if (list.length === 1) {
    await startApplication(chatId, list[0].id);
    return;
  }
  await sendTelegramMessage(chatId, "На какой турнир хотите записаться?", {
    buttons: list.map((t) => [{ text: tournamentButtonLabel(t), callback_data: `apply_start:${t.id}` }]),
  });
}

async function continueApplication(chatId: number, text: string) {
  const state = pendingApplications.get(chatId);
  if (!state) return;

  if (state.step === "name") {
    if (text.trim().length < 2 || text.trim().length > 80) {
      await sendTelegramMessage(chatId, "Введите имя длиной от 2 до 80 символов:", {
        buttons: ABORT_BUTTON,
      });
      return;
    }
    state.name = text.trim();
    state.step = "phone";
    await sendTelegramMessage(chatId, "Шаг 2 из 3 · Ваш телефон\nНажмите кнопку ниже или введите номер вручную.", { requestContact: true });
    return;
  }

  if (state.step === "phone") {
    const phone = text.trim();
    if (!/^[\d\s()+-]+$/.test(phone) || !/^(?:[78])?\d{10}$/.test(phone.replace(/\D/g, ""))) {
      await sendTelegramMessage(
        chatId,
        "Похоже на некорректный номер телефона, попробуйте ещё раз:",
        { buttons: ABORT_BUTTON },
      );
      return;
    }
    state.phone = "+7" + normalizePhone(phone);
    state.step = "consent";

    const tournament = await db
      .select()
      .from(tournaments)
      .where(eq(tournaments.id, state.tournamentId))
      .limit(1)
      .then((rows) => rows[0]);
    if (!tournament) {
      pendingApplications.delete(chatId);
      await sendTelegramMessage(chatId, "Этот турнир больше недоступен.");
      return;
    }

    await sendTelegramMessage(chatId, "Шаг 3 из 3 · Проверьте заявку", { replyKeyboard: MAIN_MENU_KEYBOARD });
    const summary = await sendTelegramMessage(
      chatId,
      buildApplicationSummaryMessage({ name: state.name!, phone: state.phone, tournament }),
      {
        buttons: [
          [{ text: "✅ Отправить заявку", callback_data: "apply_confirm" }],
          [{ text: "✏️ Изменить данные", callback_data: "apply_restart" }],
          [{ text: "Отмена", callback_data: "apply_abort" }],
        ],
      },
    );
    state.summaryMessageId = summary?.message_id;
  }
}

async function confirmApplication(chatId: number, telegramUsername?: string) {
  const state = pendingApplications.get(chatId);
  pendingApplications.delete(chatId);
  if (!state || !state.name || !state.phone) {
    await sendTelegramMessage(chatId, "Сессия заявки истекла, начните заново.");
    return;
  }

  const result = await createRegistration({
    tournamentId: state.tournamentId,
    name: state.name,
    phone: state.phone,
    telegramChatId: String(chatId),
    telegramUsername,
  });

  if (result.error) {
    await sendTelegramMessage(chatId, `❌ ${result.error}`);
    return;
  }

  if (result.tournament) {
    await sendTelegramMessage(chatId, buildRegisteredMessage(state.name, result.tournament), {
      replyKeyboard: MAIN_MENU_KEYBOARD,
    });
  }
}

// --- menu actions --------------------------------------------------------

async function handleClubRating(chatId: number) {
  const leaders = await db.select({ name: players.name, rating: players.rating, tournamentsPlayed: players.tournamentsPlayed })
    .from(players).orderBy(desc(players.rating), asc(players.name)).limit(5);
  if (leaders.length === 0) {
    await sendTelegramMessage(chatId, "Рейтинг появится после первого завершённого турнира.", { replyKeyboard: MAIN_MENU_KEYBOARD });
    return;
  }
  let place = 0;
  let previousRating: number | null = null;
  const lines = leaders.map((player) => {
    if (player.rating !== previousRating) place++;
    previousRating = player.rating;
    return `${place}. <b>${escapeHtml(player.name)}</b> — ${Math.round(player.rating)} очков · ${player.tournamentsPlayed} турн.`;
  });
  await sendTelegramMessage(chatId, `<b>🏆 Рейтинг Royal63</b>\n\n${lines.join("\n")}\n\nПолная таблица и история — на сайте клуба.`, { replyKeyboard: MAIN_MENU_KEYBOARD });
}

async function handleMyRating(chatId: number) {
  const [player] = await db.select().from(players)
    .where(eq(players.telegramChatId, String(chatId)))
    .orderBy(desc(players.updatedAt)).limit(1);
  if (!player) {
    await sendTelegramMessage(chatId, "Ваш рейтинг появится здесь после первого завершённого турнира. Если вы уже играли, попросите организатора связать заявку с этим Telegram-аккаунтом.", { replyKeyboard: MAIN_MENU_KEYBOARD });
    return;
  }
  const recent = await db.select({ tournamentId: ratingHistory.tournamentId, place: ratingHistory.place, points: ratingHistory.pointsEarned })
    .from(ratingHistory).where(eq(ratingHistory.playerId, player.id)).orderBy(desc(ratingHistory.createdAt)).limit(3);
  const tournamentsById = new Map((await Promise.all(recent.map(async (result) => {
    const [tournament] = await db.select({ id: tournaments.id, title: tournaments.title }).from(tournaments).where(eq(tournaments.id, result.tournamentId)).limit(1);
    return tournament;
  }))).filter((item) => item != null).map((item) => [item.id, item.title]));
  const history = recent.map((result) => `• ${escapeHtml(tournamentsById.get(result.tournamentId) ?? "Турнир")} — ${result.place}-е место, ${result.points >= 0 ? "+" : ""}${Math.round(result.points)} очков`);
  await sendTelegramMessage(chatId,
    `<b>👤 ${escapeHtml(player.name)}</b>\n🏆 ${Math.round(player.rating)} очков · ${player.tournamentsPlayed} турн.` +
    (history.length ? `\n\n<b>Последние результаты</b>\n${history.join("\n")}` : ""),
    { replyKeyboard: MAIN_MENU_KEYBOARD },
  );
}

async function handleMyRegistrations(chatId: number) {
  const rows = await db
    .select()
    .from(registrations)
    .where(eq(registrations.telegramChatId, String(chatId)));

  const withTournaments = await Promise.all(
    rows.map(async (r) => {
      const [tournament] = await db
        .select()
        .from(tournaments)
        .where(eq(tournaments.id, r.tournamentId))
        .limit(1);
      return tournament ? { tournament, status: r.status, tableNumber: r.tableNumber, seatNumber: r.seatNumber, place: r.place } : null;
    }),
  );

  await sendPossiblyLongMessage(
    chatId,
    buildMyRegistrationsMessage(withTournaments.filter((r) => r !== null)),
    { replyKeyboard: MAIN_MENU_KEYBOARD },
  );

  // Only pending/approved registrations can still be cancelled — offer a
  // button per one, same cancel:<id> callback the /cancel command uses.
  const cancellable = rows.filter((r) => r.status === "pending" || r.status === "approved");
  if (cancellable.length === 0) return;

  await sendTelegramMessage(chatId, "Отменить одну из заявок:", {
    buttons: await buildCancelButtons(cancellable),
  });
}

async function handleNextTournamentInfo(chatId: number) {
  const tournament = await getNextTournament();
  if (!tournament) {
    await sendTelegramMessage(chatId, "Сейчас нет предстоящих турниров.", {
      replyKeyboard: MAIN_MENU_KEYBOARD,
    });
    return;
  }
  const spotsLeft = await getSpotsLeft(tournament);
  const appUrl = miniAppUrl(tournament.id);
  await sendTelegramMessage(chatId, buildNextTournamentMessage(tournament, spotsLeft), {
    buttons: spotsLeft === null || spotsLeft > 0 ? [[appUrl
      ? { text: "Открыть и записаться", web_app: { url: appUrl } }
      : { text: "✍️ Записаться на этот турнир", callback_data: `apply_start:${tournament.id}` }]] : undefined,
    replyKeyboard: MAIN_MENU_KEYBOARD,
  });
}

async function handleCancelCommand(chatId: number) {
  const active = await db
    .select()
    .from(registrations)
    .where(
      and(
        eq(registrations.telegramChatId, String(chatId)),
        inArray(registrations.status, ["pending", "approved"]),
      ),
    );

  if (active.length === 0) {
    await sendTelegramMessage(chatId, "У вас нет активных заявок для отмены.");
    return;
  }

  await sendTelegramMessage(chatId, "Выберите заявку для отмены. На следующем шаге попросим подтверждение.", {
    buttons: await buildCancelButtons(active),
  });
}

// --- /start --------------------------------------------------------------

async function handleStart(chatId: number, token: string | undefined, telegramUsername?: string) {
  if (!token) {
    await sendTelegramMessage(
      chatId,
      miniAppUrl()
        ? "Привет! Турниры и запись доступны в приложении клуба — откройте его кнопкой меню. Здесь будут уведомления, а также быстрые команды для заявок и рейтинга 👇"
        : "Привет! Здесь можно записаться на турнир, посмотреть свои заявки и получать уведомления. Выберите пункт в меню ниже 👇",
      { replyKeyboard: MAIN_MENU_KEYBOARD },
    );
    return;
  }

  const [registration] = await db
    .select()
    .from(registrations)
    .where(eq(registrations.cancelToken, token))
    .limit(1);

  if (!registration) {
    await sendTelegramMessage(
      chatId,
      "Не нашли вашу заявку — возможно, ссылка устарела или заявка уже отозвана.",
      { replyKeyboard: MAIN_MENU_KEYBOARD },
    );
    return;
  }

  if (registration.telegramChatId && registration.telegramChatId !== String(chatId)) {
    await sendTelegramMessage(chatId, "Заявка уже связана с другим Telegram-аккаунтом. Обратитесь к организатору.", { replyKeyboard: MAIN_MENU_KEYBOARD });
    return;
  }

  await db
    .update(registrations)
    .set({ telegramChatId: String(chatId), telegramUsername: telegramUsername ?? null })
    .where(eq(registrations.id, registration.id));

  const [tournament] = await db
    .select()
    .from(tournaments)
    .where(eq(tournaments.id, registration.tournamentId))
    .limit(1);

  if (tournament) {
    await sendTelegramMessage(chatId, buildRegisteredMessage(registration.name, tournament), {
      replyKeyboard: MAIN_MENU_KEYBOARD,
    });
  }
}

// --- admin chat ------------------------------------------------------------

// Tracks admin chats waiting on a search query after tapping "🔍 Найти
// игрока" — same in-memory trade-off as pendingApplications above.
const pendingAdminSearch = new Map<number, { messageId: number; userId?: number }>();

async function sendAdminMenu(chatId: number) {
  await sendTelegramMessage(chatId, "Меню организатора Royal63.", { removeKeyboard: true });
  await sendTelegramMessage(chatId, "Выберите действие:", { buttons: ADMIN_MENU_BUTTONS });
}

async function promptAdminSearch(chatId: number, userId?: number) {
  const prompt = await sendTelegramMessage(
    chatId,
    "Ответьте на это сообщение: имя, телефон, @username или Telegram ID игрока. Также можно отправить /find запрос.",
    { forceReply: true },
  );
  if (prompt) pendingAdminSearch.set(chatId, { messageId: prompt.message_id, userId });
}

async function handlePendingApplications(chatId: number) {
  const rows = await db.select().from(registrations)
    .where(eq(registrations.status, "pending"))
    .orderBy(asc(registrations.createdAt))
    .limit(30);
  if (rows.length === 0) {
    await sendTelegramMessage(chatId, "Заявок на рассмотрении нет.", { buttons: ADMIN_MENU_BUTTONS });
    return;
  }
  await sendTelegramMessage(chatId, `На рассмотрении ${rows.length} заявок. По каждой выберите решение:`, {
    buttons: ADMIN_MENU_BUTTONS,
  });
  for (const row of rows) {
    const [tournament] = await db.select().from(tournaments)
      .where(eq(tournaments.id, row.tournamentId)).limit(1);
    if (!tournament) continue;
    await sendTelegramMessage(chatId, buildAdminNewRegistrationMessage({
      name: row.name, phone: row.phone, email: row.email,
      comment: row.comment, tournament,
    }), { buttons: [[
      { text: "✅ Подтвердить", callback_data: `approve:${row.id}` },
      { text: "❌ Отклонить", callback_data: `reject:${row.id}` },
    ]] });
  }
}

async function handleAdminSearch(chatId: number, rawQuery: string) {
  const query = rawQuery.trim();
  if (!query) {
    await sendTelegramMessage(chatId, "Пустой запрос — попробуйте ещё раз.", {
      buttons: ADMIN_MENU_BUTTONS,
    });
    return;
  }

  const rows = await db
    .select()
    .from(registrations)
    .where(inArray(registrations.status, ["pending", "approved"]));
  const matches = rows.filter((r) => matchesSearchQuery(r, query));

  if (matches.length === 0) {
    await sendTelegramMessage(chatId, "Ничего не найдено.", { buttons: ADMIN_MENU_BUTTONS });
    return;
  }

  const withTournaments = await Promise.all(
    matches.map(async (r) => {
      const [t] = await db.select().from(tournaments).where(eq(tournaments.id, r.tournamentId)).limit(1);
      return { ...r, tournamentTitle: t?.title ?? `#${r.tournamentId}` };
    }),
  );

  await sendPossiblyLongMessage(chatId, buildAdminSearchResultsMessage(withTournaments), {
    buttons: ADMIN_MENU_BUTTONS,
  });
  await sendTelegramMessage(chatId, "Отменить одну из найденных заявок:", {
    buttons: await buildAdminCancelButtons(matches),
  });
}

// Admins can pull up any tournament's roster, not just the nearest one —
// includes hidden test tournaments (unlike the player-facing pickers)
// and completed ones, since staff legitimately want to review both.
async function handleParticipantsMenu(chatId: number) {
  const list = await db.select().from(tournaments).orderBy(desc(tournaments.startsAt)).limit(20);
  if (list.length === 0) {
    await sendTelegramMessage(chatId, "Турниров пока нет.", { buttons: ADMIN_MENU_BUTTONS });
    return;
  }
  await sendTelegramMessage(chatId, "Заявки какого турнира показать?", {
    buttons: [...list.map((t) => [
      {
        text: `${tournamentButtonLabel(t)}${t.isHidden ? " (тест)" : ""}`,
        callback_data: `participants_show:${t.id}`,
      },
    ]), [{ text: "↩️ Меню организатора", callback_data: "admin_menu" }]],
  });
}

async function handleParticipantsList(chatId: number, tournamentId: number) {
  const [tournament] = await db.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1);
  if (!tournament) {
    await sendTelegramMessage(chatId, "Турнир не найден.", { buttons: ADMIN_MENU_BUTTONS });
    return;
  }

  const rows = await db
    .select()
    .from(registrations)
    .where(eq(registrations.tournamentId, tournament.id));
  // Once the tournament starts, confirmed players move from "approved"
  // through "playing"/"eliminated" — the roster should still list them as
  // confirmed rather than appearing to lose everyone the moment it goes live.
  const approved = rows.filter(
    (r) => r.status === "approved" || r.status === "playing" || r.status === "eliminated",
  );
  const pending = rows.filter((r) => r.status === "pending");

  await sendPossiblyLongMessage(chatId, buildParticipantsListMessage(tournament, approved, pending), {
    buttons: ADMIN_MENU_BUTTONS,
  });
}

// The admin (staff) chat gets its own commands, entirely separate from the
// player-facing menu below — same bot, different job. Anything here that
// isn't a recognized admin command is left unanswered, since this chat also
// doubles as a normal group chat for organizers to talk to each other.
async function handleAdminMessage(chatId: number, text: string, message: NonNullable<TelegramUpdate["message"]>) {
  const pendingSearch = pendingAdminSearch.get(chatId);
  if (pendingSearch && message.reply_to_message?.message_id === pendingSearch.messageId &&
      (pendingSearch.userId == null || pendingSearch.userId === message.from?.id)) {
    pendingAdminSearch.delete(chatId);
    await handleAdminSearch(chatId, text);
    return;
  }

  const findMatch = /^\/find(?:@\w+)?(?:\s+(.+))?$/.exec(text);
  if (findMatch?.[1]) {
    await handleAdminSearch(chatId, findMatch[1]);
    return;
  }

  if (text === ADMIN_MENU_LABELS.pending || /^\/pending\b/.test(text)) {
    await handlePendingApplications(chatId);
    return;
  }
  if (text === ADMIN_MENU_LABELS.participants || /^\/participants\b/.test(text)) {
    await handleParticipantsMenu(chatId);
    return;
  }
  if (text === ADMIN_MENU_LABELS.search || findMatch) {
    await promptAdminSearch(chatId, message.from?.id);
    return;
  }
  // Telegram keeps an old reply keyboard until the bot explicitly replaces it.
  // A staff member may still see the player keyboard from before this group
  // was configured as the admin chat; replace it instead of silently ignoring
  // those buttons (or treating them as a player-search query).
  if (/^\/(start|help|menu)\b/.test(text) ||
      (Object.values(MENU_LABELS) as string[]).includes(text)) {
    await sendAdminMenu(chatId);
  }
}

// --- routing ---------------------------------------------------------------

function isMenuCommand(text: string) {
  return text.startsWith("/") || (Object.values(MENU_LABELS) as string[]).includes(text);
}

async function handleMessage(update: TelegramUpdate) {
  const contact = update.message?.contact;
  const text = update.message?.text?.trim() ?? contact?.phone_number;
  const chatId = update.message?.chat.id;
  if (!text || !chatId) return;
  if (contact && contact.user_id !== update.message?.from?.id) {
    await sendTelegramMessage(chatId, "Поделитесь своим контактом или введите номер вручную.");
    return;
  }

  const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (adminChatId && String(chatId) === String(adminChatId)) {
    await handleAdminMessage(chatId, text, update.message!);
    return;
  }

  if (chatId < 0) return; // Player flows contain private contact details.
  if (contact && pendingApplications.get(chatId)?.step !== "phone") {
    await sendTelegramMessage(chatId, "Выберите турнир через меню, затем отправьте имя и телефон по шагам.", { replyKeyboard: MAIN_MENU_KEYBOARD });
    return;
  }
  if (pendingApplications.has(chatId) && /^\/cancel\b/.test(text)) {
    pendingApplications.delete(chatId);
    await sendTelegramMessage(chatId, "Заполнение заявки отменено. Ранее отправленные заявки сохранены.", { replyKeyboard: MAIN_MENU_KEYBOARD });
    return;
  }
  if (pendingApplications.has(chatId) && !isMenuCommand(text)) {
    await continueApplication(chatId, text);
    return;
  }
  pendingApplications.delete(chatId);

  const startMatch = /^\/start(?:\s+(\S+))?/.exec(text);
  if (startMatch) {
    await handleStart(chatId, startMatch[1], update.message?.from?.username);
    return;
  }
  if (/^\/cancel\b/.test(text)) {
    await handleCancelCommand(chatId);
    return;
  }
  if (/^\/status\b/.test(text)) {
    await handleMyRegistrations(chatId);
    return;
  }
  if (/^\/profile\b/.test(text) || text === MENU_LABELS.myRating) {
    await handleMyRating(chatId);
    return;
  }
  if (/^\/rating\b/.test(text) || text === MENU_LABELS.rating) {
    await handleClubRating(chatId);
    return;
  }
  if (/^\/tournaments\b/.test(text) || text === MENU_LABELS.tournaments) {
    await handleApplyMenu(chatId);
    return;
  }
  if (text === MENU_LABELS.menu || /^\/menu\b/.test(text)) {
    await handleStart(chatId, undefined);
    return;
  }
  if (text === MENU_LABELS.myRegistrations) {
    await handleMyRegistrations(chatId);
    return;
  }
  if (text === MENU_LABELS.nextTournament) {
    await handleNextTournamentInfo(chatId);
    return;
  }
  if (text === MENU_LABELS.apply) {
    await handleApplyMenu(chatId);
    return;
  }
  if (text === MENU_LABELS.help || /^\/help\b/.test(text)) {
    await sendTelegramMessage(chatId, buildHelpMessage(Boolean(miniAppUrl())), { replyKeyboard: MAIN_MENU_KEYBOARD });
    return;
  }

  await sendTelegramMessage(chatId, "Не совсем понял — используйте меню ниже 👇", {
    replyKeyboard: MAIN_MENU_KEYBOARD,
  });
}

// Approve/reject buttons only ever appear on messages posted to the admin
// chat, so a callback coming from that same chat id is authorization enough
// — there's no separate login for the bot side of the admin flow.
async function handleApproveRejectCallback(
  query: NonNullable<TelegramUpdate["callback_query"]>,
  action: "approve" | "reject",
  id: number,
) {
  if (!query.message) return;

  const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!adminChatId || String(query.message.chat.id) !== String(adminChatId)) {
    await answerCallbackQuery(query.id, "Недостаточно прав");
    return;
  }

  const [current] = await db.select({ status: registrations.status })
    .from(registrations).where(eq(registrations.id, id)).limit(1);
  if (!current || current.status !== "pending") {
    await answerCallbackQuery(query.id, "Заявка уже обработана или отозвана");
    return;
  }

  const status = action === "approve" ? "approved" : "rejected";
  const result = await setRegistrationStatus(id, status);
  if (result.error) {
    await answerCallbackQuery(query.id, result.error);
    return;
  }

  await answerCallbackQuery(query.id, status === "approved" ? "Одобрено" : "Отклонено");

  const decisionLabel = status === "approved" ? "✅ Подтверждено" : "❌ Отклонено";
  const decidedBy = query.from.first_name ?? query.from.username ?? "";
  const originalText = escapeHtml(query.message.text ?? "");
  await editMessageText(
    query.message.chat.id,
    query.message.message_id,
    `${originalText}\n\n${decisionLabel}${decidedBy ? ` — ${escapeHtml(decidedBy)}` : ""}`,
    { removeButtons: true },
  );
}

// Cancel buttons only ever appear on messages sent to the applicant's own
// chat, so the authorization boundary is "this callback came from the same
// chat the registration is linked to" rather than an admin chat check.
async function handleCancelCallback(
  query: NonNullable<TelegramUpdate["callback_query"]>,
  id: number,
  confirmed = false,
) {
  if (!query.message) return;
  const chatId = query.message.chat.id;

  const [registration] = await db
    .select()
    .from(registrations)
    .where(eq(registrations.id, id))
    .limit(1);

  if (!registration || String(registration.telegramChatId) !== String(chatId)) {
    await answerCallbackQuery(query.id, "Заявка не найдена");
    return;
  }

  if (registration.status === "playing" || registration.status === "eliminated") {
    await answerCallbackQuery(query.id, "Турнир уже начался — обратитесь к организатору");
    return;
  }

  if (!confirmed) {
    const [t] = await db.select().from(tournaments).where(eq(tournaments.id, registration.tournamentId)).limit(1);
    await answerCallbackQuery(query.id);
    await sendTelegramMessage(chatId, `Отменить заявку на «${escapeHtml(t?.title ?? "турнир") }»?\nЧтобы вернуться, потребуется подать новую заявку.`, { buttons: [
      [{ text: "Да, отменить заявку", callback_data: `cancel_confirm:${id}` }],
      [{ text: "Нет, оставляем", callback_data: "cancel_keep" }],
    ] });
    return;
  }
  await db.delete(registrations).where(and(eq(registrations.id, id), inArray(registrations.status, ["pending", "approved", "rejected"])));
  await answerCallbackQuery(query.id, "Отозвано");
  await editMessageText(chatId, query.message.message_id, "✅ Заявка отозвана.", {
    removeButtons: true,
  });
}

// Reminders re-ask "you're still coming?" rather than just informing — this
// just acknowledges, same authorization boundary as handleCancelCallback
// (the callback must come from the chat the registration is linked to).
async function handleConfirmAttendCallback(
  query: NonNullable<TelegramUpdate["callback_query"]>,
  id: number,
) {
  if (!query.message) return;
  const chatId = query.message.chat.id;

  const [registration] = await db
    .select()
    .from(registrations)
    .where(eq(registrations.id, id))
    .limit(1);

  if (!registration || String(registration.telegramChatId) !== String(chatId)) {
    await answerCallbackQuery(query.id, "Заявка не найдена");
    return;
  }

  if (registration.status !== "approved") {
    await answerCallbackQuery(query.id, "Статус заявки изменился. Откройте «Мои заявки».");
    return;
  }
  await answerCallbackQuery(query.id, "Отлично, ждём вас!");
  await editMessageText(
    chatId,
    query.message.message_id,
    `${escapeHtml(query.message.text ?? "")}\n\n✅ Участие подтверждено`,
    { removeButtons: true },
  );
}

// Cancellation triggered by staff via the admin chat's "🔍 Найти игрока" —
// authorized by the callback coming from the admin chat itself (like
// approve/reject), not by matching the registration's own telegramChatId
// the way the player's own cancel:<id> button is.
async function handleAdminCancelCallback(
  query: NonNullable<TelegramUpdate["callback_query"]>,
  id: number,
) {
  if (!query.message) return;

  const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!adminChatId || String(query.message.chat.id) !== String(adminChatId)) {
    await answerCallbackQuery(query.id, "Недостаточно прав");
    return;
  }

  const [registration] = await db.select().from(registrations).where(eq(registrations.id, id)).limit(1);
  if (!registration) {
    await answerCallbackQuery(query.id, "Заявка не найдена");
    return;
  }

  if (registration.status === "playing" || registration.status === "eliminated") {
    await answerCallbackQuery(query.id, "Турнир уже начался — используйте панель организатора");
    return;
  }

  await db.delete(registrations).where(eq(registrations.id, id));
  await answerCallbackQuery(query.id, "Отменено");

  const decidedBy = query.from.first_name ?? query.from.username ?? "";
  const originalText = escapeHtml(query.message.text ?? "");
  await editMessageText(
    query.message.chat.id,
    query.message.message_id,
    `${originalText}\n\n✅ Отменено${decidedBy ? ` — ${escapeHtml(decidedBy)}` : ""}`,
    { removeButtons: true },
  );

  if (registration.telegramChatId) {
    const [tournament] = await db
      .select()
      .from(tournaments)
      .where(eq(tournaments.id, registration.tournamentId))
      .limit(1);
    if (tournament) {
      sendTelegramMessage(registration.telegramChatId, buildAdminCancelledMessage(tournament)).catch((err) =>
        console.error("[telegram] admin-cancel notify failed:", err),
      );
    }
  }
}

async function handleApplyCallback(
  query: NonNullable<TelegramUpdate["callback_query"]>,
  action: "confirm" | "abort" | "restart",
) {
  if (!query.message) return;
  const chatId = query.message.chat.id;

  if (action === "abort") {
    pendingApplications.delete(chatId);
    await answerCallbackQuery(query.id, "Отменено");
    await editMessageText(chatId, query.message.message_id, "Заполнение заявки отменено.", { removeButtons: true });
    await sendTelegramMessage(chatId, "Выберите действие в меню.", { replyKeyboard: MAIN_MENU_KEYBOARD });
    return;
  }

  const current = pendingApplications.get(chatId);
  if (!current || current.step !== "consent" || current.summaryMessageId !== query.message.message_id) {
    await answerCallbackQuery(query.id, "Эта кнопка устарела. Используйте последнюю заявку или начните заново.");
    return;
  }
  if (action === "restart") {
    const state = pendingApplications.get(chatId);
    if (!state) return;
    await answerCallbackQuery(query.id);
    await editMessageText(chatId, query.message.message_id, escapeHtml(query.message.text ?? ""), {
      removeButtons: true,
    });
    await startApplication(chatId, state.tournamentId, true);
    return;
  }

  await answerCallbackQuery(query.id, "Отправляем…");
  await editMessageText(chatId, query.message.message_id, escapeHtml(query.message.text ?? ""), {
    removeButtons: true,
  });
  await confirmApplication(chatId, query.from.username);
}

// Only ever shown on the picker sent to the admin chat, so the same
// admin-chat authorization boundary as approve/reject and admin_cancel.
async function handleParticipantsShowCallback(
  query: NonNullable<TelegramUpdate["callback_query"]>,
  tournamentId: number,
) {
  if (!query.message) return;

  const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!adminChatId || String(query.message.chat.id) !== String(adminChatId)) {
    await answerCallbackQuery(query.id, "Недостаточно прав");
    return;
  }

  await answerCallbackQuery(query.id);
  await handleParticipantsList(query.message.chat.id, tournamentId);
}

async function handleCallbackQuery(update: TelegramUpdate) {
  const query = update.callback_query;
  if (!query?.data || !query.message) return;

  if (["admin_menu", "admin_pending", "admin_participants", "admin_find"].includes(query.data)) {
    const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
    if (!adminChatId || String(query.message.chat.id) !== String(adminChatId)) {
      await answerCallbackQuery(query.id, "Недостаточно прав");
      return;
    }
    await answerCallbackQuery(query.id);
    if (query.data === "admin_pending") await handlePendingApplications(query.message.chat.id);
    else if (query.data === "admin_participants") await handleParticipantsMenu(query.message.chat.id);
    else if (query.data === "admin_find") await promptAdminSearch(query.message.chat.id, query.from.id);
    else await sendAdminMenu(query.message.chat.id);
    return;
  }

  const approveRejectMatch = /^(approve|reject):(\d+)$/.exec(query.data);
  if (approveRejectMatch) {
    const [, action, idStr] = approveRejectMatch;
    await handleApproveRejectCallback(query, action as "approve" | "reject", Number(idStr));
    return;
  }

  if (query.message.chat.id < 0 && !/^(approve|reject|admin_cancel|participants_show):/.test(query.data)) {
    await answerCallbackQuery(query.id, "Откройте личный чат с ботом");
    return;
  }
  if (query.data === "cancel_keep") {
    await answerCallbackQuery(query.id, "Заявка сохранена");
    await editMessageText(query.message.chat.id, query.message.message_id, "Заявка сохранена. Ждём вас!", { removeButtons: true });
    return;
  }
  const confirmedCancel = /^cancel_confirm:(\d+)$/.exec(query.data);
  if (confirmedCancel) {
    await handleCancelCallback(query, Number(confirmedCancel[1]), true);
    return;
  }
  const cancelMatch = /^cancel:(\d+)$/.exec(query.data);
  if (cancelMatch) {
    await handleCancelCallback(query, Number(cancelMatch[1]));
    return;
  }

  const confirmAttendMatch = /^confirm_attend:(\d+)$/.exec(query.data);
  if (confirmAttendMatch) {
    await handleConfirmAttendCallback(query, Number(confirmAttendMatch[1]));
    return;
  }

  const adminCancelMatch = /^admin_cancel:(\d+)$/.exec(query.data);
  if (adminCancelMatch) {
    await handleAdminCancelCallback(query, Number(adminCancelMatch[1]));
    return;
  }

  const participantsShowMatch = /^participants_show:(\d+)$/.exec(query.data);
  if (participantsShowMatch) {
    await handleParticipantsShowCallback(query, Number(participantsShowMatch[1]));
    return;
  }

  const applyStartMatch = /^apply_start:(\d+)$/.exec(query.data);
  if (applyStartMatch) {
    await answerCallbackQuery(query.id);
    const tournamentId = Number(applyStartMatch[1]);
    const appUrl = miniAppUrl(tournamentId);
    if (appUrl) {
      await sendTelegramMessage(query.message.chat.id, "Запись теперь в приложении клуба:", {
        buttons: [[{ text: "Открыть и записаться", web_app: { url: appUrl } }]],
      });
    } else {
      await startApplication(query.message.chat.id, tournamentId);
    }
    return;
  }

  if (query.data === "apply_confirm") {
    await handleApplyCallback(query, "confirm");
    return;
  }
  if (query.data === "apply_restart") {
    await handleApplyCallback(query, "restart");
    return;
  }
  if (query.data === "apply_abort") {
    await handleApplyCallback(query, "abort");
  }
}

export async function handleUpdate(update: TelegramUpdate) {
  if (update.callback_query) {
    await handleCallbackQuery(update);
    return;
  }
  await handleMessage(update);
}

let running = false;

export function startTelegramBot() {
  if (running || !process.env.TELEGRAM_BOT_TOKEN) return;
  running = true;
  configureMiniAppMenu().catch((err) => console.error("[telegram] mini app menu setup failed:", err));

  let offset = 0;
  (async function poll() {
    while (running) {
      try {
        const updates = await getTelegramUpdates(offset, 30);
        for (const update of updates) {
          offset = update.update_id + 1;
          await handleUpdate(update).catch((err) =>
            console.error("[telegram] failed to handle update:", err),
          );
        }
      } catch (err) {
        console.error("[telegram] polling error, retrying in 3s:", err);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  })();
}
