import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/server";
import { getSessionCookie, verifySession } from "@/lib/auth";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validUuid = (v: any): string | null =>
  !v ? null : UUID_RE.test(String(v)) ? String(v) : null;

export async function PUT(req: NextRequest) {
  const token = await getSessionCookie();
  const payload = await verifySession(token || "");
  if (!payload || payload.role !== "admin")
    return NextResponse.json({ error: "Нет доступа" }, { status: 403 });

  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Невалидный JSON" }, { status: 400 });

  const {
    season,
    maintenance,
    maintenanceConfig,
    versionName,
    news,
    archive,
    matches,
    fighters,
    tracks,
    style,
    brackets,
    activeBracketId,
  } = body;

  try {
    // 1. Удаление старых данных (порядок важен из-за Foreign Key!)
    //    Сначала ставки, потом треки, матчи, бойцы, бракеты.
    await supabaseAdmin.from("bets").delete().neq("id", "__never__");
    await supabaseAdmin.from("tracks").delete().neq("id", "__never__");
    await supabaseAdmin.from("matches").delete().neq("id", "__never__");
    await supabaseAdmin.from("fighters").delete().neq("id", "__never__");

    await supabaseAdmin
      .from("site_config")
      .update({ active_bracket_id: null })
      .eq("id", 1);
    await supabaseAdmin
      .from("brackets")
      .delete()
      .neq("id", "00000000-0000-0000-0000-000000000000");
    await supabaseAdmin.from("news").delete().neq("id", "__never__");

    // 2. Сетки (генерируем UUID там, где нет валидного)
    const bracketIdMap = new Map<string, string>();
    if (brackets?.length) {
      const validBrackets = brackets.map((b: any) => {
        const oldId = String(b.id ?? "");
        const id = validUuid(oldId) || crypto.randomUUID();
        bracketIdMap.set(oldId, id);
        return { id, name: b.name, type: b.type };
      });
      const { error } = await supabaseAdmin.from("brackets").insert(validBrackets);
      if (error) throw new Error("brackets insert: " + error.message);
    }

    // 3. Бойцы (id может быть не-UUID — приводим к UUID и запоминаем мэппинг)
    const fighterIdMap = new Map<string, string>();
    if (fighters?.length) {
      const rows = fighters.map((f: any) => {
        const oldId = String(f.id ?? "");
        const id = validUuid(oldId) || crypto.randomUUID();
        fighterIdMap.set(oldId, id);
        return {
          id,
          name: f.name,
          user_id: validUuid(f.userId),
          prev_score: f.prevScore,
          total_score: f.totalScore,
          bracket_id: bracketIdMap.get(String(f.bracketId ?? "")) ?? validUuid(f.bracketId),
        };
      });
      const { error } = await supabaseAdmin.from("fighters").insert(rows);
      if (error) throw new Error("fighters insert: " + error.message);
    }

    // 4. Матчи (id тоже приводим к UUID; ссылки на бойцов — через fighterIdMap)
    const matchIdMap = new Map<string, string>();
    if (matches?.length) {
      const rows = matches.map((m: any) => {
        const oldId = String(m.id ?? "");
        const id = validUuid(oldId) || crypto.randomUUID();
        matchIdMap.set(oldId, id);
        return {
          id,
          round: m.round,
          match_index: m.index,
          fighter1: m.fighter1 ? fighterIdMap.get(String(m.fighter1)) ?? validUuid(m.fighter1) : null,
          fighter2: m.fighter2 ? fighterIdMap.get(String(m.fighter2)) ?? validUuid(m.fighter2) : null,
          is_completed: !!m.isCompleted,
          is_betting_open: !!m.isBettingOpen,
          is_tracks_open: !!m.isTracksOpen,
          is_final: !!m.isFinal,
          odds1: m.odds1,
          odds2: m.odds2,
          score1: m.score1,
          score2: m.score2,
          winner: m.winner ? fighterIdMap.get(String(m.winner)) ?? validUuid(m.winner) : null,
          bracket_id:
            bracketIdMap.get(String(m.bracketId ?? "")) ?? validUuid(m.bracketId),
        };
      });
      const { error } = await supabaseAdmin.from("matches").insert(rows);
      if (error) throw new Error("matches insert: " + error.message);
    }

    // 5. Треки (match_id и fighter_id — через мэппинги)
    if (tracks?.length) {
      const rows = tracks.map((t: any) => ({
        id: validUuid(t.id) || crypto.randomUUID(),
        match_id: matchIdMap.get(String(t.matchId ?? "")) ?? validUuid(t.matchId),
        fighter_id:
          fighterIdMap.get(String(t.fighterId ?? "")) ?? validUuid(t.fighterId),
        url: t.url,
        is_published: !!t.isPublished,
        score: t.score,
      }));
      const { error } = await supabaseAdmin.from("tracks").insert(rows);
      if (error) throw new Error("tracks insert: " + error.message);
    }

    // 6. Новости
    if (news?.length) {
      const rows = news.map((n: any, i: number) => ({
        id: validUuid(n.id) || crypto.randomUUID(),
        title: n.title,
        subtitle: n.subtitle,
        url: n.url,
        bg_color: n.bgColor,
        border_color: n.borderColor,
        text_color: n.textColor,
        enabled: !!n.enabled,
        sort_order: i,
      }));
      const { error } = await supabaseAdmin.from("news").insert(rows);
      if (error) throw new Error("news insert: " + error.message);
    }

    // 7. Конфиг — в самом конце, active_bracket_id через мэппинг
    const activeBracket = activeBracketId
      ? bracketIdMap.get(String(activeBracketId)) ?? validUuid(activeBracketId)
      : null;

    const { error: configErr } = await supabaseAdmin
      .from("site_config")
      .update({
        season,
        archive,
        style,
        maintenance: !!maintenance,
        maintenance_config: maintenanceConfig,
        version_name: versionName,
        active_bracket_id: activeBracket,
      })
      .eq("id", 1);
    if (configErr) throw new Error("site_config update: " + configErr.message);

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error("Ошибка сохранения:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}