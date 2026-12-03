import { createClient as createServerClient } from "@/lib/supabase/server";
import { createAdminClient, hasValidServiceRoleJwt } from "@/lib/supabase/admin";
import { NextResponse } from "next/server";

function getAdminClientIfValid() {
  return hasValidServiceRoleJwt() ? createAdminClient() : null;
}

export async function GET(
  _req: Request,
  props: { params: Promise<{ caseId: string }> }
) {
  try {
    const { caseId } = await props.params;
    if (!caseId) {
      return NextResponse.json({ blockoutProtocol: null }, { status: 400 });
    }

    const supabase = await createServerClient();
    const adminSupabase = getAdminClientIfValid();
    const dbClient = adminSupabase || supabase;
    let { data: dbCase, error: readErr } = await dbClient
      .from("cases")
      .select("doctor_notes")
      .eq("id", caseId)
      .single();

    if (readErr && adminSupabase) {
      ({ data: dbCase } = await supabase
        .from("cases")
        .select("doctor_notes")
        .eq("id", caseId)
        .single());
    }

    const notes =
      typeof dbCase?.doctor_notes === "string"
        ? JSON.parse(dbCase.doctor_notes)
        : dbCase?.doctor_notes;

    return NextResponse.json({
      blockoutProtocol: notes?.blockoutProtocol ?? null,
    });
  } catch {
    return NextResponse.json({ blockoutProtocol: null });
  }
}

export async function POST(
  req: Request,
  props: { params: Promise<{ caseId: string }> }
) {
  try {
    const { caseId } = await props.params;
    if (!caseId) {
      return NextResponse.json({ error: "Missing caseId parameter." }, { status: 400 });
    }

    const supabase = await createServerClient();
    const {
      data: { user },
      error: authErr,
    } = await supabase.auth.getUser();

    if (authErr || !user) {
      return NextResponse.json({ error: "Unauthorized. Please sign in." }, { status: 401 });
    }

    const body = await req.json();
    const { blockoutProtocol } = body;
    if (blockoutProtocol !== null && typeof blockoutProtocol !== "object") {
      return NextResponse.json(
        { error: "Invalid payload: blockoutProtocol object or null required." },
        { status: 400 }
      );
    }

    const adminClient = getAdminClientIfValid();
    const dbClient = adminClient || supabase;

    // Preserve all existing doctor_notes fields (general, stageRemarks, link_access, etc.)
    let { data: existingRow, error: readErr } = await dbClient
      .from("cases")
      .select("doctor_notes")
      .eq("id", caseId)
      .single();

    if (readErr && adminClient) {
      ({ data: existingRow } = await supabase
        .from("cases")
        .select("doctor_notes")
        .eq("id", caseId)
        .single());
    }

    const existingNotes =
      typeof existingRow?.doctor_notes === "string"
        ? JSON.parse(existingRow.doctor_notes)
        : existingRow?.doctor_notes && typeof existingRow.doctor_notes === "object"
        ? existingRow.doctor_notes
        : {};

    const mergedNotes = { ...existingNotes };
    if (blockoutProtocol === null) {
      delete mergedNotes.blockoutProtocol;
    } else {
      mergedNotes.blockoutProtocol = {
        ...blockoutProtocol,
        updatedAt: new Date().toISOString(),
      };
    }

    let { error: dbErr } = await dbClient
      .from("cases")
      .update({ doctor_notes: mergedNotes })
      .eq("id", caseId);

    if (dbErr && adminClient) {
      ({ error: dbErr } = await supabase
        .from("cases")
        .update({ doctor_notes: mergedNotes })
        .eq("id", caseId));
    }

    if (dbErr) {
      return NextResponse.json({ error: dbErr.message }, { status: 500 });
    }

    return NextResponse.json({ ok: true, blockoutProtocol: mergedNotes.blockoutProtocol });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || "Failed to save blockout protocol." },
      { status: 500 }
    );
  }
}
