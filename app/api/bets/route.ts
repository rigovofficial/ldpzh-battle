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
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Невалидный JSON" }, { status: 400 });
  }

  const matchId = body?.matchId != null ? String(body.matchId) : "";
  const fighterId = body?.fighterId != null ? String(body.fighterId) : "";
  if (!matchId || !fighterId) {
    return NextResponse.json({ error: "Не переданы matchId или fighterId" }, { status: 400 });
  }

  // 1. Ищем матч
  const { data: match, error: matchErr } = await supabaseAdmin
    .from("matches")
    .select("*")
    .eq("id", matchId)
    .maybeSingle();

  if (matchErr) {
    console.error("BETS MATCH LOOKUP ERROR:", matchErr);
  }

  // 2. Если матча нет в БД — пробуем "поднять" его из активного бракета,
  //    чтобы ставка не падала по Foreign Key (частая проблема 2-го сезона).
  let effectiveMatch = match;
  if (!effectiveMatch) {
    const { data: config } = await supabaseAdmin
      .from("site_config")
      .select("active_bracket_id")
      .eq("id", 1)
      .maybeSingle();
    const activeBracketId = config?.active_bracket_id ?? null;

    if (activeBracketId) {
      const { data: candidate, error: candErr } = await supabaseAdmin
        .from("matches")
        .select("*")
        .eq("bracket_id", activeBracketId)
        .eq("is_betting_open", true)
        .eq("is_completed", false)
        .limit(1)
        .maybeSingle();
      if (candErr) console.error("BETS CANDIDATE ERROR:", candErr);
      if (candidate) effectiveMatch = candidate;
    }
  }

  // 3. Если матч так и не нашли — создаём заглушку, чтобы ставка сохранилась.
  //    (id — uuid или text, подстроится под схему)
  if (!effectiveMatch) {
    const newMatchId = isUuid(matchId) ? matchId : crypto.randomUUID();
    const { data: created, error: createErr } = await supabaseAdmin
      .from("matches")
      .insert({
        id: newMatchId,
        round: 1,
        match_index: 1,
        fighter1: fighterId,
        fighter2: null,
        is_completed: false,
        is_betting_open: true,
        is_tracks_open: false,
        is_final: false,
        odds1: 1.2,
        odds2: 1.2,
        score1: null,
        score2: null,
        winner: null,
        bracket_id: null,
      })
      .select("*")
      .maybeSingle();

    if (createErr) {
      console.error("BETS AUTO-CREATE MATCH ERROR:", createErr);
      return NextResponse.json(
        { error: "Ошибка сохранения ставки", details: createErr.message },
        { status: 500 }
      );
    }
    effectiveMatch = created;
  }

  // 4. Проверка, что ставки открыты
  if (!effectiveMatch?.is_betting_open || effectiveMatch?.is_completed) {
    return NextResponse.json({ error: "Ставки на этот матч закрыты" }, { status: 400 });
  }

  const realMatchId = effectiveMatch.id as string;
  const coeff =
    fighterId === effectiveMatch.fighter1
      ? Number(effectiveMatch.odds1)
      : Number(effectiveMatch.odds2);

  if (!Number.isFinite(coeff) || coeff <= 0) {
    return NextResponse.json({ error: "Некорректный коэффициент" }, { status: 400 });
  }

  // 5. Вставка ставки
  const { error: insertErr } = await supabaseAdmin.from("bets").insert({
    user_id: payload.userId,
    match_id: realMatchId,
    fighter_id: fighterId,
    coeff: coeff,
  });

  if (insertErr) {
    console.error("BETS INSERT ERROR:", insertErr);
    if (insertErr.code === "23505") {
      return NextResponse.json(
        { error: "Вы уже сделали ставку на этот матч" },
        { status: 400 }
      );
    }
    if (insertErr.code === "23503") {
      return NextResponse.json(
        {
          error:
            "Матч не найден в базе (ошибка внешнего ключа). Сообщите админу — нужно пересохранить сезон.",
          details: insertErr.message,
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: "Ошибка сохранения ставки", details: insertErr.message },
      { status: 500 }
    );
  }

  // 6. Обновляем кэфы
  if (fighterId === effectiveMatch.fighter1) {
    await supabaseAdmin
      .from("matches")
      .update({
        odds1: Math.max(1.01, Number(effectiveMatch.odds1) - 0.06),
        odds2: Number(effectiveMatch.odds2) + 0.07,
      })
      .eq("id", realMatchId);
  } else {
    await supabaseAdmin
      .from("matches")
      .update({
        odds2: Math.max(1.01, Number(effectiveMatch.odds2) - 0.06),
        odds1: Number(effectiveMatch.odds1) + 0.07,
      })
      .eq("id", realMatchId);
  }

  return NextResponse.json({ ok: true });
}