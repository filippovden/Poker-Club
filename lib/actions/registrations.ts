"use server";

import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNotNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db/client";
import {
  players,
  ratingHistory,
  registrations,
  tournamentActions,
  tournamentClocks,
  tournaments,
  type Registration,
  type Tournament,
} from "@/lib/db/schema";
import { getSession } from "@/lib/auth/session";
import { sendTelegramMessage, tournamentRegistrationDeepLink } from "@/lib/telegram/client";
import { buildSeatAssignedMessage } from "@/lib/telegram/messages";
import { setRegistrationStatus } from "@/lib/registrations/set-status";
import { createRegistration } from "@/lib/registrations/create";
import { planBalancedSeats, shuffle } from "@/lib/tournaments/seating";
import { computeRatingChange } from "@/lib/tournaments/rating";
import { normalizePhone } from "@/lib/phone";
import type { ActionResult } from "@/lib/actions/tournaments";
import { elapsedAt } from "@/lib/tournament-clock";

const registerSchema = z.object({
  name: z.string().trim().min(2, "Введите имя").max(120),
  phone: z
    .string()
    .trim()
    .min(5, "Введите номер телефона")
    .max(32)
    .regex(/^[\d\s()+-]+$/, "Похоже на некорректный номер телефона"),
  email: z
    .string()
    .trim()
    .max(200)
    .email("Похоже на некорректный email")
    .optional()
    .or(z.literal("")),
  comment: z.string().trim().max(500, "Слишком длинный комментарий").optional().or(z.literal("")),
  consent: z.literal("on", "Нужно согласие на обработку персональных данных"),
  age: z.literal("on", "Нужно подтверждение возраста 18+"),
  // honeypot: real users never fill this hidden field
  website: z.string().max(0).optional().or(z.literal("")),
});

export interface RegisterResult {
  error?: string;
  success?: boolean;
  cancelToken?: string;
  telegramLink?: string;
}

export async function registerForTournamentAction(
  tournamentId: number,
  _prev: RegisterResult,
  formData: FormData,
): Promise<RegisterResult> {
  const parsed = registerSchema.safeParse({
    name: formData.get("name"),
    phone: formData.get("phone"),
    email: formData.get("email") || "",
    comment: formData.get("comment") || "",
    consent: formData.get("consent"),
    age: formData.get("age"),
    website: formData.get("website") || "",
  });

  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message || "Некорректные данные" };
  }
  if (parsed.data.website) {
    // honeypot tripped — pretend success, do nothing
    return { success: true, cancelToken: "" };
  }

  const result = await createRegistration({
    tournamentId,
    name: parsed.data.name,
    phone: parsed.data.phone,
    email: parsed.data.email || null,
    comment: parsed.data.comment || null,
  });
  if (result.error) return { error: result.error };

  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");

  return {
    success: true,
    cancelToken: result.cancelToken,
    telegramLink: result.cancelToken
      ? (tournamentRegistrationDeepLink(result.cancelToken) ?? undefined)
      : undefined,
  };
}

export async function cancelRegistrationAction(token: string) {
  const [registration] = await db
    .select()
    .from(registrations)
    .where(eq(registrations.cancelToken, token))
    .limit(1);

  if (!registration) return { error: "Регистрация не найдена или уже отменена" };
  // An old bookmarked cancel link shouldn't be able to pull a player out of
  // a tournament that's already underway or finished — that would delete
  // their live stack/place and the rating history built on top of it.
  if (registration.status === "playing" || registration.status === "eliminated") {
    return { error: "Турнир уже начался — самостоятельная отмена недоступна, обратитесь к организатору" };
  }

  await db.delete(registrations).where(eq(registrations.cancelToken, token));
  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
  return { success: true, tournamentId: registration.tournamentId };
}

export interface LookupResultItem {
  registration: Pick<Registration, "id" | "name" | "status" | "tableNumber" | "seatNumber" | "checkedIn" | "place">;
  tournament: Pick<Tournament, "id" | "title" | "startsAt" | "status">;
}

export interface LookupResult {
  error?: string;
  items?: LookupResultItem[];
}

// Self-service status lookup for anyone who applied without linking Telegram.
// Name + phone is only a convenience check, so return a small public view:
// never include the cancellation token, email, comment, or Telegram ID.
export async function lookupRegistrationsAction(phone: string, name: string): Promise<LookupResult> {
  const normalizedPhone = normalizePhone(phone);
  const normalizedName = name.trim().toLowerCase();
  if (normalizedPhone.length < 10 || !normalizedName) {
    return { error: "Введите телефон и имя, указанные при регистрации" };
  }

  // Two single-table queries rather than a join: this app's sqlite-proxy
  // driver (lib/db/client.ts) rebuilds every row as a plain object keyed
  // by column name, so a joined `select()` between two tables that share
  // column names (id, status, created_at — both registrations and
  // tournaments have all three) silently collapses those columns into
  // each other, misaligning every value in the row. Never join two
  // tables here without either giving every column a unique alias or, as
  // below, avoiding the join entirely.
  const allRegs = await db.select().from(registrations);
  const matches = allRegs.filter(
    (r) => normalizePhone(r.phone) === normalizedPhone && r.name.trim().toLowerCase() === normalizedName,
  );

  if (matches.length === 0) {
    return { error: "Заявки не найдены — проверьте телефон и имя (как указывали при регистрации)" };
  }

  const tournamentIds = [...new Set(matches.map((r) => r.tournamentId))];
  const matchedTournaments = await db.select().from(tournaments).where(inArray(tournaments.id, tournamentIds));
  const tournamentById = new Map(matchedTournaments.map((t) => [t.id, t]));

  const items = matches
    .map((r) => {
      const t = tournamentById.get(r.tournamentId);
      return t && !t.isHidden
        ? {
            registration: {
              id: r.id,
              name: r.name,
              status: r.status,
              tableNumber: r.tableNumber,
              seatNumber: r.seatNumber,
              checkedIn: r.checkedIn,
              place: r.place,
            },
            tournament: { id: t.id, title: t.title, startsAt: t.startsAt, status: t.status },
          }
        : null;
    })
    .filter((item): item is LookupResultItem => item !== null)
    .sort((a, b) => new Date(b.tournament.startsAt).getTime() - new Date(a.tournament.startsAt).getTime());

  if (items.length === 0) {
    return { error: "Заявки не найдены — проверьте телефон и имя (как указывали при регистрации)" };
  }

  return { items };
}

async function requireAdmin() {
  const session = await getSession();
  if (!session) throw new Error("Требуется авторизация");
  return session;
}

// The live-play actions below do a read (e.g. "how many are still playing")
// followed by writes based on that read — two rapid clicks (a double-click,
// or two admins acting on the same tournament at once) can interleave
// between that read and write, since each `await` yields back to the event
// loop. A single Node process serving this app means a simple in-memory
// per-tournament lock is enough to serialize them; it wouldn't help across
// multiple server instances, but this app only ever runs one.
const busyTournaments = new Set<number>();

async function withTournamentLock<T extends { error?: string }>(
  tournamentId: number,
  run: () => Promise<T>,
): Promise<T> {
  if (busyTournaments.has(tournamentId)) {
    return { error: "Другое действие с этим турниром уже выполняется — подождите секунду и повторите" } as T;
  }
  busyTournaments.add(tournamentId);
  try {
    return await run();
  } finally {
    busyTournaments.delete(tournamentId);
  }
}

export async function adminListRegistrations(tournamentId: number) {
  await requireAdmin();
  return db
    .select()
    .from(registrations)
    .where(eq(registrations.tournamentId, tournamentId))
    .orderBy(registrations.createdAt);
}

export interface ParticipantSearchRow {
  id: number;
  name: string;
  phone: string;
  status: string;
  tournamentId: number;
  tournamentTitle: string;
  createdAt: string;
}

// The bot already has a phone/name search, but only inside the admin
// Telegram chat — this is the same lookup for the web dashboard, so
// finding "has this person ever applied" doesn't require opening every
// tournament's "Заявки" dialog one at a time.
export async function adminSearchParticipants(query: string): Promise<ParticipantSearchRow[]> {
  await requireAdmin();
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const digitsQ = normalizePhone(query);

  const [allRegistrations, allTournaments] = await Promise.all([
    db.select().from(registrations).orderBy(desc(registrations.createdAt)),
    db.select({ id: tournaments.id, title: tournaments.title }).from(tournaments),
  ]);
  const tournamentById = new Map(allTournaments.map((t) => [t.id, t.title]));
  const rows = allRegistrations.flatMap((r): ParticipantSearchRow[] => {
    const tournamentTitle = tournamentById.get(r.tournamentId);
    return tournamentTitle ? [{
      id: r.id, name: r.name, phone: r.phone, status: r.status,
      createdAt: r.createdAt, tournamentId: r.tournamentId, tournamentTitle,
    }] : [];
  });

  return rows.filter(
    (r) =>
      r.name.toLowerCase().includes(q) ||
      r.phone.toLowerCase().includes(q) ||
      (digitsQ.length >= 4 && normalizePhone(r.phone).includes(digitsQ)),
  );
}

export interface TournamentActionRow {
  id: number;
  playerName: string;
  adminUsername: string | null;
  type: string;
  chips: number | null;
  money: number | null;
  createdAt: string;
}

// The rebuy/addon/eliminate audit log (tournament_actions) was write-only —
// logged on every action but nowhere to actually read it back. This is the
// read side, for the "История действий" list in the live tournament view.
export async function adminListTournamentActions(tournamentId: number): Promise<TournamentActionRow[]> {
  await requireAdmin();
  const [actions, allRegistrations] = await Promise.all([
    db.select().from(tournamentActions).where(eq(tournamentActions.tournamentId, tournamentId)).orderBy(desc(tournamentActions.createdAt)),
    db.select({ id: registrations.id, name: registrations.name }).from(registrations).where(eq(registrations.tournamentId, tournamentId)),
  ]);
  const nameById = new Map(allRegistrations.map((r) => [r.id, r.name]));
  return actions.flatMap((action): TournamentActionRow[] => {
    const playerName = nameById.get(action.registrationId);
    return playerName ? [{
      id: action.id, playerName, adminUsername: action.adminUsername,
      type: action.type, chips: action.chips, money: action.money,
      createdAt: action.createdAt,
    }] : [];
  });
}

export async function adminRemoveRegistration(id: number) {
  await requireAdmin();
  await db.delete(registrations).where(eq(registrations.id, id));
  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
}

export interface UpdateContactResult {
  error?: string;
  success?: boolean;
}

// Fixes a typo'd name/phone without deleting and recreating the whole
// application (which would lose its seat, status, and history).
export async function adminUpdateRegistrationContact(
  id: number,
  name: string,
  phone: string,
): Promise<UpdateContactResult> {
  await requireAdmin();
  const trimmedName = name.trim();
  const trimmedPhone = phone.trim();
  if (trimmedName.length < 2) return { error: "Введите имя" };
  if (trimmedPhone.length < 5) return { error: "Введите номер телефона" };

  await db
    .update(registrations)
    .set({ name: trimmedName, phone: trimmedPhone })
    .where(eq(registrations.id, id));
  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
  return { success: true };
}

export interface AddWalkInResult {
  error?: string;
  success?: boolean;
}

// Adds someone straight in as approved — a walk-in who never applied
// through the site/bot, or a quick manual entry when the admin just wants
// to seat a real body at a real table right now. Table/seat are optional;
// if both are given, refuses to double-book a seat someone's already in.
export async function adminAddWalkIn(
  tournamentId: number,
  name: string,
  phone: string,
  tableNumber: number | null,
  seatNumber: number | null,
): Promise<AddWalkInResult> {
  await requireAdmin();
  const trimmedName = name.trim();
  const trimmedPhone = phone.trim();
  if (trimmedName.length < 2) return { error: "Введите имя" };
  if (trimmedPhone.length < 5) return { error: "Введите номер телефона" };
  if ((tableNumber == null) !== (seatNumber == null)) return { error: "Укажите и стол, и место" };
  if (tableNumber != null && (!Number.isSafeInteger(tableNumber) || tableNumber < 1 || !Number.isSafeInteger(seatNumber) || seatNumber! < 1)) {
    return { error: "Неверный номер стола или места" };
  }

  return withTournamentLock<AddWalkInResult>(tournamentId, async () => {
    const [tournament] = await db.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1);
    if (!tournament) return { error: "Турнир не найден" };
    if (tournament.status === "completed") return { error: "Турнир уже завершён" };

    const hasTables = tournament.tableCount != null && tournament.seatsPerTable != null;
    if (!hasTables && tableNumber != null) return { error: "Для турнира не настроены столы" };
    if (hasTables && tableNumber != null && (tableNumber > tournament.tableCount! || seatNumber! > tournament.seatsPerTable!)) {
      return { error: "Такого стола или места нет в схеме турнира" };
    }

    const active = await db.select({ status: registrations.status, tableNumber: registrations.tableNumber, seatNumber: registrations.seatNumber })
      .from(registrations)
      .where(and(eq(registrations.tournamentId, tournamentId), inArray(registrations.status, ["approved", "playing", "eliminated"])));
    if (tournament.maxPlayers != null && active.length >= tournament.maxPlayers) return { error: "Все места в турнире заняты" };

    let assignedTable = tableNumber;
    let assignedSeat = seatNumber;
    const occupied = new Set(active.filter((r) => r.status !== "eliminated" && r.tableNumber != null && r.seatNumber != null).map((r) => `${r.tableNumber}:${r.seatNumber}`));
    if (assignedTable != null && occupied.has(`${assignedTable}:${assignedSeat}`)) {
      return { error: `Стол ${assignedTable}, место ${assignedSeat} уже занято` };
    }
    if (tournament.status === "live" && hasTables && assignedTable == null) {
      for (let table = 1; table <= tournament.tableCount! && assignedTable == null; table++) {
        for (let seat = 1; seat <= tournament.seatsPerTable!; seat++) {
          if (!occupied.has(`${table}:${seat}`)) { assignedTable = table; assignedSeat = seat; break; }
        }
      }
      if (assignedTable == null) return { error: "Все места за столами заняты" };
    }

    const playing = tournament.status === "live";
    await db.insert(registrations).values({
      tournamentId,
      name: trimmedName,
      phone: trimmedPhone,
      cancelToken: randomUUID(),
      status: playing ? "playing" : "approved",
      tableNumber: assignedTable,
      seatNumber: assignedSeat,
      currentStack: playing ? tournament.startingStack : null,
    });

    revalidatePath("/tournaments");
    revalidatePath("/admin/dashboard");
    return { success: true };
  });
}

export async function adminSetRegistrationStatus(
  id: number,
  status: "pending" | "approved" | "rejected",
) {
  await requireAdmin();
  const result = await setRegistrationStatus(id, status);
  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
  return result;
}

export interface BulkApproveResult {
  approved: number;
  failed: number;
}

// Approves every still-pending application one at a time (reusing the same
// per-registration capacity check and Telegram notify as a single approve)
// rather than in parallel — sequential calls mean the capacity check on
// registration N sees registration N-1's approval already counted, so a
// tournament with fewer open seats than pending applicants stops exactly
// at the cap instead of overbooking.
export async function adminApproveAllPending(tournamentId: number): Promise<BulkApproveResult> {
  await requireAdmin();
  const pending = await db
    .select({ id: registrations.id })
    .from(registrations)
    .where(and(eq(registrations.tournamentId, tournamentId), eq(registrations.status, "pending")));

  let approved = 0;
  let failed = 0;
  for (const r of pending) {
    const result = await setRegistrationStatus(r.id, "approved");
    if (result.error) failed++;
    else approved++;
  }

  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
  return { approved, failed };
}

export interface AssignSeatsResult {
  error?: string;
  seated?: number;
  unseated?: number;
  notCheckedIn?: number;
}

// Seats only the not-yet-seated approved applicants — players who are
// already seated keep their table/seat (re-running this after new
// approvals shouldn't move people who already told their friends where
// they're sitting). New arrivals are shuffled (Fisher-Yates) and then
// each placed at whichever table currently has the fewest occupants, so
// the whole tournament stays balanced (every table within 1 player of
// every other) no matter how many passes this runs across.
//
// When the tournament has QR check-in enabled, only approved applicants
// who actually scanned the door QR are eligible for a *new* seat — this
// is what makes seating reflect who showed up, not just who applied.
// Anyone already seated keeps their seat either way (an admin's earlier
// manual placement isn't retroactively undone by this).
export async function adminAssignSeats(tournamentId: number): Promise<AssignSeatsResult> {
  await requireAdmin();

  const [tournament] = await db
    .select()
    .from(tournaments)
    .where(eq(tournaments.id, tournamentId))
    .limit(1);

  if (!tournament?.tableCount || !tournament?.seatsPerTable) {
    return { error: "Для этого турнира не настроена рассадка по столам" };
  }
  const { tableCount, seatsPerTable } = tournament;

  const approved = await db
    .select()
    .from(registrations)
    .where(and(eq(registrations.tournamentId, tournamentId), eq(registrations.status, "approved")));

  const isValidSeat = (t: number | null, s: number | null): t is number =>
    t != null && s != null && t >= 1 && t <= tableCount && s >= 1 && s <= seatsPerTable;

  const alreadySeated = approved.filter((r) => isValidSeat(r.tableNumber, r.seatNumber));
  const notYetSeated = approved.filter((r) => !isValidSeat(r.tableNumber, r.seatNumber));
  const needsSeating = tournament.checkinRequired
    ? notYetSeated.filter((r) => r.checkedIn)
    : notYetSeated;
  const notCheckedIn = tournament.checkinRequired
    ? notYetSeated.filter((r) => !r.checkedIn).length
    : 0;

  const occupiedByTable: Set<number>[] = Array.from({ length: tableCount }, () => new Set<number>());
  for (const r of alreadySeated) {
    occupiedByTable[r.tableNumber! - 1].add(r.seatNumber!);
  }

  const shuffled = shuffle(needsSeating);
  const plan = planBalancedSeats(shuffled.length, tableCount, seatsPerTable, occupiedByTable);
  const toSeat = shuffled.slice(0, plan.length);
  const overflow = shuffled.slice(plan.length);

  for (const [i, reg] of toSeat.entries()) {
    await db.update(registrations).set(plan[i]).where(eq(registrations.id, reg.id));
    // Only the newly-seated get pinged — re-running this after new
    // approvals shouldn't re-notify everyone who was already seated.
    if (reg.telegramChatId) {
      sendTelegramMessage(
        reg.telegramChatId,
        buildSeatAssignedMessage(tournament, plan[i].tableNumber, plan[i].seatNumber),
      ).catch((err) => console.error("[telegram] seat notify failed:", err));
    }
  }
  for (const reg of overflow) {
    if (reg.tableNumber != null || reg.seatNumber != null) {
      await db
        .update(registrations)
        .set({ tableNumber: null, seatNumber: null })
        .where(eq(registrations.id, reg.id));
    }
  }

  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
  return { seated: alreadySeated.length + toSeat.length, unseated: overflow.length, notCheckedIn };
}

// --- live tournament play: start, rebuy/addon, elimination, finish -------

export async function adminStartTournament(tournamentId: number): Promise<ActionResult> {
  await requireAdmin();

  return withTournamentLock<ActionResult>(tournamentId, async () => {
    const [tournament] = await db
      .select()
      .from(tournaments)
      .where(eq(tournaments.id, tournamentId))
      .limit(1);
    if (!tournament) return { error: "Турнир не найден" };

    await db.update(tournaments).set({ status: "live" }).where(eq(tournaments.id, tournamentId));

    // A tournament without a seating plan starts every approved player.
    // With tables configured, only seated players receive a stack.
    await db
      .update(registrations)
      .set({ status: "playing", currentStack: tournament.startingStack ?? null })
      .where(
        tournament.tableCount != null && tournament.seatsPerTable != null
          ? and(eq(registrations.tournamentId, tournamentId), eq(registrations.status, "approved"), isNotNull(registrations.tableNumber), isNotNull(registrations.seatNumber))
          : and(eq(registrations.tournamentId, tournamentId), eq(registrations.status, "approved")),
      );

    revalidatePath("/tournaments");
    revalidatePath("/admin/dashboard");
    return { success: true };
  });
}

export interface StackActionResult {
  error?: string;
  success?: boolean;
  newStack?: number;
}

export async function adminRebuyOrAddon(
  registrationId: number,
  type: "rebuy" | "addon",
  chips: number,
  money: number,
  paymentMethod?: "cash" | "transfer" | "qr" | "terminal" | null,
): Promise<StackActionResult> {
  const session = await requireAdmin();

  const [reg] = await db.select().from(registrations).where(eq(registrations.id, registrationId)).limit(1);
  if (!reg) return { error: "Игрок не найден" };
  if (reg.status !== "playing") return { error: "Игрок сейчас не в игре" };

  return withTournamentLock<StackActionResult>(reg.tournamentId, async () => {
    const newStack = (reg.currentStack ?? 0) + chips;
    await db
      .update(registrations)
      .set({
        currentStack: newStack,
        rebuyCount: type === "rebuy" ? reg.rebuyCount + 1 : reg.rebuyCount,
        addonCount: type === "addon" ? reg.addonCount + 1 : reg.addonCount,
        totalSpent: reg.totalSpent + money,
        // Каждый ребай/аддон может быть оплачен иначе, чем сам бай-ин —
        // фиксируем последний способ оплаты прямо в момент внесения денег,
        // чтобы «Итог за вечер» не требовал отдельного похода в «Заявки».
        ...(paymentMethod !== undefined ? { paymentMethod } : {}),
      })
      .where(eq(registrations.id, registrationId));

    await db.insert(tournamentActions).values({
      tournamentId: reg.tournamentId,
      registrationId,
      adminUsername: session.username,
      type,
      chips,
      money,
    });

    revalidatePath("/tournaments");
    revalidatePath("/admin/dashboard");
    return { success: true, newStack };
  });
}

export interface EliminateResult {
  error?: string;
  success?: boolean;
  place?: number;
  tournamentFinished?: boolean;
}

// Places are assigned strictly in reverse elimination order — the first
// player(s) out get the lowest place (equal to however many were still live
// including them), each subsequent bust gets a better place. Passing more
// than one id handles a simultaneous multi-way bust (e.g. two players
// all-in against each other in the same hand) — poker convention awards
// every player in that hand the *better* of the places they'd otherwise
// span (two players busting out of 5 live are both "tied for 4th", not
// 4th and 5th separately), so the batch place is live-count minus batch
// size plus one, computed once for the whole group. Once one player
// remains, they never need their own "eliminate" click — there's no one
// left to bust them, so they're automatically crowned 1st.
export async function adminEliminatePlayers(registrationIds: number[]): Promise<EliminateResult> {
  const ids = [...new Set(registrationIds)];
  if (ids.length === 0) return { error: "Не выбрано ни одного игрока" };
  const session = await requireAdmin();

  const regs = await db.select().from(registrations).where(inArray(registrations.id, ids));
  if (regs.length !== ids.length) return { error: "Некоторые игроки не найдены" };
  if (regs.some((r) => r.status !== "playing")) return { error: "Не все выбранные игроки сейчас в игре" };
  const tournamentId = regs[0].tournamentId;
  if (regs.some((r) => r.tournamentId !== tournamentId)) {
    return { error: "Нельзя отметить вылет игроков из разных турниров одновременно" };
  }

  return withTournamentLock<EliminateResult>(tournamentId, async () => {
    const live = await db
      .select({ id: registrations.id })
      .from(registrations)
      .where(and(eq(registrations.tournamentId, tournamentId), eq(registrations.status, "playing")));

    const place = live.length - ids.length + 1;
    const eliminatedAt = new Date().toISOString();

    await db
      .update(registrations)
      .set({ status: "eliminated", place, eliminatedAt })
      .where(inArray(registrations.id, ids));

    for (const registrationId of ids) {
      await db.insert(tournamentActions).values({
        tournamentId,
        registrationId,
        adminUsername: session.username,
        type: "eliminate",
      });
    }

    // Normally the admin never clicks "eliminate" on the very last player (no
    // one is left to bust them), so `remaining === 1` is the common finish —
    // that lone survivor is auto-crowned 1st. But if the last player(s) *are*
    // eliminated directly (e.g. a manual correction), `remaining <= 0` still
    // means the tournament is over, just with no one left to crown.
    const remaining = live.length - ids.length;
    let tournamentFinished = false;
    if (remaining <= 1) {
      if (remaining === 1) {
        const winner = live.find((r) => !ids.includes(r.id));
        if (winner) {
          await db
            .update(registrations)
            .set({ status: "eliminated", place: 1, eliminatedAt: new Date().toISOString() })
            .where(eq(registrations.id, winner.id));
        }
      }
      tournamentFinished = true;
    }

    revalidatePath("/tournaments");
    revalidatePath("/admin/dashboard");
    return { success: true, place, tournamentFinished };
  });
}

export interface FinishTournamentResult {
  error?: string;
  success?: boolean;
  ratingsUpdated?: number;
}

// Rating is only computed once every seat has a final place — a tournament
// that's still 3-handed doesn't have enough information to score anyone
// fairly yet.
// Shared by adminFinishTournament and adminRecalculateRating — reads every
// eliminated+placed registration for the tournament, scores each against
// the field, and records/applies it. Assumes any previous rating effect
// this tournament had has already been undone by the caller.
async function applyRatingForTournament(
  tournamentId: number,
): Promise<{ error?: string; ratingsUpdated?: number }> {
  const finished = await db
    .select()
    .from(registrations)
    .where(
      and(
        eq(registrations.tournamentId, tournamentId),
        eq(registrations.status, "eliminated"),
        isNotNull(registrations.place),
      ),
    );
  if (finished.length === 0) {
    return { error: "Нет результатов для подсчёта рейтинга" };
  }

  const playerCount = finished.length;
  let ratingsUpdated = 0;

  for (const reg of finished) {
    const phone = normalizePhone(reg.phone);
    let [player] = await db.select().from(players).where(eq(players.phone, phone)).limit(1);
    if (!player) {
      const [created] = await db
        .insert(players)
        .values({ phone, name: reg.name, telegramChatId: reg.telegramChatId })
        .returning();
      player = created;
    }

    const { pointsEarned, newRating } = computeRatingChange(player.rating, reg.place!, playerCount);

    await db.insert(ratingHistory).values({
      playerId: player.id,
      tournamentId,
      oldRating: player.rating,
      newRating,
      place: reg.place!,
      pointsEarned,
    });

    await db
      .update(players)
      .set({
        rating: newRating,
        tournamentsPlayed: player.tournamentsPlayed + 1,
        name: reg.name,
        telegramChatId: reg.telegramChatId ?? player.telegramChatId,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(players.id, player.id));

    await db.update(registrations).set({ playerId: player.id }).where(eq(registrations.id, reg.id));
    ratingsUpdated++;
  }

  return { ratingsUpdated };
}

export async function adminFinishTournament(tournamentId: number): Promise<FinishTournamentResult> {
  await requireAdmin();

  const [tournament] = await db.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1);
  if (!tournament) return { error: "Турнир не найден" };

  return withTournamentLock<FinishTournamentResult>(tournamentId, async () => {
    const stillPlaying = await db
      .select({ id: registrations.id })
      .from(registrations)
      .where(and(eq(registrations.tournamentId, tournamentId), eq(registrations.status, "playing")));
    if (stillPlaying.length > 0) {
      return { error: `В турнире ещё ${stillPlaying.length} играющих — сначала доиграйте до конца` };
    }

    // Test tournaments (is_hidden) are for trying out the live-play tools —
    // they must never touch the real players/rating tables, or fake test
    // names would show up in the public rating.
    if (tournament.isHidden) {
      const [clock] = await db.select().from(tournamentClocks).where(eq(tournamentClocks.tournamentId, tournamentId)).limit(1);
      if (clock?.runningSince) await db.update(tournamentClocks).set({ elapsedSeconds: elapsedAt(Date.now(), clock.elapsedSeconds, clock.runningSince), runningSince: null }).where(eq(tournamentClocks.tournamentId, tournamentId));
      await db.update(tournaments).set({ status: "completed" }).where(eq(tournaments.id, tournamentId));
      revalidatePath("/tournaments");
      revalidatePath("/admin/dashboard");
      return { success: true, ratingsUpdated: 0 };
    }

    const result = await applyRatingForTournament(tournamentId);
    if (result.error) return result;

    const [clock] = await db.select().from(tournamentClocks).where(eq(tournamentClocks.tournamentId, tournamentId)).limit(1);
    if (clock?.runningSince) await db.update(tournamentClocks).set({ elapsedSeconds: elapsedAt(Date.now(), clock.elapsedSeconds, clock.runningSince), runningSince: null }).where(eq(tournamentClocks.tournamentId, tournamentId));
    await db.update(tournaments).set({ status: "completed" }).where(eq(tournaments.id, tournamentId));

    revalidatePath("/tournaments");
    revalidatePath("/admin/dashboard");
    revalidatePath("/rating");
    return { success: true, ratingsUpdated: result.ratingsUpdated };
  });
}

export interface RecalculateRatingResult {
  error?: string;
  success?: boolean;
  ratingsUpdated?: number;
}

// An admin can already hand-correct a wrong `place` on a completed
// tournament's eliminated rows (in the Заявки dialog) — what was missing
// was a way to then recompute the rating this tournament already applied,
// using the corrected places. Only safe when this was the *last*
// tournament finished for every affected player: if a later tournament
// already built its own rating change on top of this one, undoing this
// one first would invalidate that later math too, so it refuses instead
// of silently corrupting it.
export async function adminRecalculateRating(tournamentId: number): Promise<RecalculateRatingResult> {
  await requireAdmin();

  const [tournament] = await db.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1);
  if (!tournament) return { error: "Турнир не найден" };
  if (tournament.status !== "completed") return { error: "Турнир ещё не завершён" };

  return withTournamentLock<RecalculateRatingResult>(tournamentId, async () => {
    const previousHistory = await db
      .select()
      .from(ratingHistory)
      .where(eq(ratingHistory.tournamentId, tournamentId));
    if (previousHistory.length === 0) {
      return { error: "Для этого турнира ещё не считался рейтинг" };
    }

    for (const entry of previousHistory) {
      const [laterEntry] = await db
        .select({ id: ratingHistory.id })
        .from(ratingHistory)
        .where(and(eq(ratingHistory.playerId, entry.playerId), gt(ratingHistory.id, entry.id)))
        .limit(1);
      if (laterEntry) {
        const [player] = await db
          .select({ name: players.name })
          .from(players)
          .where(eq(players.id, entry.playerId))
          .limit(1);
        return {
          error: `Нельзя пересчитать — у игрока «${player?.name ?? "#" + entry.playerId}» уже есть более поздний турнир с посчитанным рейтингом`,
        };
      }
    }

    for (const entry of previousHistory) {
      const [player] = await db.select().from(players).where(eq(players.id, entry.playerId)).limit(1);
      if (player) {
        await db
          .update(players)
          .set({ rating: entry.oldRating, tournamentsPlayed: Math.max(0, player.tournamentsPlayed - 1) })
          .where(eq(players.id, player.id));
      }
      await db.delete(ratingHistory).where(eq(ratingHistory.id, entry.id));
    }

    const result = await applyRatingForTournament(tournamentId);
    if (result.error) return result;

    revalidatePath("/tournaments");
    revalidatePath("/admin/dashboard");
    revalidatePath("/rating");
    return { success: true, ratingsUpdated: result.ratingsUpdated };
  });
}

export interface RebalanceResult {
  error?: string;
  success?: boolean;
  tableCount?: number;
}

// Consolidates every currently-playing player onto fewer tables as the
// field shrinks (e.g. 45 players on 5 tables of 9 drops to 31 and running
// 5 half-empty tables no longer makes sense). Unlike initial seating —
// which never moves an already-seated player — this is an explicit admin
// action that's meant to move everyone, the same way a live tournament
// "breaks" a table and randomly reseats its players elsewhere.
export async function adminRebalanceTables(tournamentId: number): Promise<RebalanceResult> {
  await requireAdmin();

  const [tournament] = await db.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1);
  if (!tournament?.tableCount || !tournament?.seatsPerTable) {
    return { error: "Для этого турнира не настроена рассадка по столам" };
  }
  const { tableCount, seatsPerTable } = tournament;

  return withTournamentLock<RebalanceResult>(tournamentId, async () => {
    const playing = await db
      .select()
      .from(registrations)
      .where(and(eq(registrations.tournamentId, tournamentId), eq(registrations.status, "playing")));

    if (playing.length === 0) return { error: "Сейчас никто не играет" };

    const targetTableCount = Math.max(1, Math.min(tableCount, Math.ceil(playing.length / seatsPerTable)));
    const shuffled = shuffle(playing);
    const emptyOccupied: Set<number>[] = Array.from({ length: targetTableCount }, () => new Set<number>());
    const plan = planBalancedSeats(shuffled.length, targetTableCount, seatsPerTable, emptyOccupied);

    for (const [i, reg] of shuffled.entries()) {
      await db.update(registrations).set(plan[i]).where(eq(registrations.id, reg.id));
    }

    revalidatePath("/tournaments");
    revalidatePath("/admin/dashboard");
    return { success: true, tableCount: targetTableCount };
  });
}

export async function adminSetSeat(
  id: number,
  tableNumber: number | null,
  seatNumber: number | null,
) {
  await requireAdmin();
  await db.update(registrations).set({ tableNumber, seatNumber }).where(eq(registrations.id, id));

  if (tableNumber != null && seatNumber != null) {
    const [reg] = await db.select().from(registrations).where(eq(registrations.id, id)).limit(1);
    if (reg?.telegramChatId) {
      const [tournament] = await db.select().from(tournaments).where(eq(tournaments.id, reg.tournamentId)).limit(1);
      if (tournament) {
        sendTelegramMessage(reg.telegramChatId, buildSeatAssignedMessage(tournament, tableNumber, seatNumber)).catch(
          (err) => console.error("[telegram] manual seat notify failed:", err),
        );
      }
    }
  }

  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
}

export async function adminSetPlace(id: number, place: number | null) {
  await requireAdmin();
  await db.update(registrations).set({ place }).where(eq(registrations.id, id));
  revalidatePath("/tournaments");
  revalidatePath("/admin/dashboard");
}

// Manual override for people the door QR doesn't work for (no smartphone,
// dead battery, etc.) — same effect as scanning and confirming themselves.
export async function adminSetCheckedIn(id: number, checkedIn: boolean) {
  await requireAdmin();
  await db
    .update(registrations)
    .set({ checkedIn, checkedInAt: checkedIn ? new Date().toISOString() : null })
    .where(eq(registrations.id, id));
  revalidatePath("/admin/dashboard");
}

export async function adminSetPaymentMethod(
  id: number,
  paymentMethod: "cash" | "transfer" | "qr" | "terminal" | null,
) {
  await requireAdmin();
  await db.update(registrations).set({ paymentMethod }).where(eq(registrations.id, id));
  revalidatePath("/admin/dashboard");
}
