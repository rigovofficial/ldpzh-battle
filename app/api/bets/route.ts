import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/server";
import { getSessionCookie, verifySession } from "@/lib/auth";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export async function GET() {
  const { data: bets, error } = await supabaseAdmin.from("bets").select("*");
  if (error) {
    console.error("BETS GET ERROR:", error);
    return NextResponse.json({ bets: [] });
  }
  return NextResponse.json({
    bets: (bets ?? []).map((b) => ({
      userId: b.user_id,
      matchId: b.match_id,
      fighterId: b.fighter_id,
      coeff: Number(b.coeff),
    })),
  });
}

export async function POST(req: NextRequest) {
  const token = await getSessionCookie();
  if (!token) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  const payload = await verifySession(token);
  if (!payload) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });

  let body: any = null;
  try { body = await req.json(); } catch { /* ignore */ }
  const matchId = body?.matchId != null ? String(body.matchId) : "";
  const fighterId = body?.fighterId != null ? String(body.fighterId) : "";
  if (!matchId || !fighterId) {
    return NextResponse.json({ error: "Не переданы matchId или fighterId" }, { status: 400 });
  }

  // 1. Ищем матч в БД
  const { data: match, error: matchErr } = await supabaseAdmin
    .from("matches")
    .select("*")
    .eq("id", matchId)
    .maybeSingle();

  if (matchErr) console.error("BETS MATCH LOOKUP ERROR:", matchErr);

  if (!match) {
    // ВАЖНО: не создаём заглушку, а честно говорим, что матч устарел.
    console.error("BETS MATCH NOT FOUND:", matchId);
    return NextResponse.json(
      { error: "Этот матч устарел (база обновилась). Обнови страницу и попробуй снова." },
      { status: 409 }
    );
  }

  if (!match.is_betting_open || match.is_completed) {
    return NextResponse.json({ error: "Ставки на этот матч закрыты" }, { status: 400 });
  }

  // 2. Проверяем, что fighterId реально участвует в этом матче
  if (fighterId !== match.fighter1 && fighterId !== match.fighter2) {
    return NextResponse.json({ error: "Боец не участвует в этом матче" }, { status: 400 });
  }

  const coeff = fighterId === match.fighter1 ? Number(match.odds1) : Number(match.odds2);
  if (!Number.isFinite(coeff) || coeff <= 0) {
    return NextResponse.json({ error: "Некорректный коэффициент" }, { status: 400 });
  }

  // 3. Вставляем ставку
  const { error: insertErr } = await supabaseAdmin.from("bets").insert({
    user_id: payload.userId,
    match_id: matchId,
    fighter_id: fighterId, // <--- Для новой колонки
    team: fighterId,       // <--- ДОБАВИТЬ ВОТ ЭТО (дублируем в старую)
    coeff: coeff,
  });

  if (insertErr) {
    console.error("BETS INSERT ERROR:", insertErr);
    if (insertErr.code === "23505") {
      return NextResponse.json({ error: "Вы уже сделали ставку на этот матч" }, { status: 400 });
    }
    if (insertErr.code === "23503") {
      return NextResponse.json(
        { error: "Ошибка базы: матч или пользователь не найден. Пересохрани сезон в админке." },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: "Ошибка сохранения ставки: " + insertErr.message }, { status: 500 });
  }

  // 4. Обновляем кэфы
  if (fighterId === match.fighter1) {
    await supabaseAdmin.from("matches").update({
      odds1: Math.max(1.01, Number(match.odds1) - 0.06),
      odds2: Number(match.odds2) + 0.07,
    }).eq("id", matchId);
  } else {
    await supabaseAdmin.from("matches").update({
      odds2: Math.max(1.01, Number(match.odds2) - 0.06),
      odds1: Number(match.odds1) + 0.07,
    }).eq("id", matchId);
  }

  return NextResponse.json({ ok: true });
}
