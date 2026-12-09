import { createClient as createServerClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { NextResponse } from "next/server";

export async function PATCH(
  req: Request,
  props: { params: Promise<{ caseId: string }> }
) {
  try {
    const params = await props.params;
    const { caseId } = params;

    if (!caseId) {
      return NextResponse.json({ error: "Missing caseId parameter." }, { status: 400 });
    }

    // 1. Verify user session
    const supabase = await createServerClient();
    const {
      data: { user },
      error: authErr,
    } = await supabase.auth.getUser();

    if (authErr || !user) {
      return NextResponse.json({ error: "Unauthorized. Please sign in." }, { status: 401 });
    }

    const body = await req.json();
    const {
      patient_name,
      clinic_name,
      clinic_email,
      doctor_name,
      is_refinement,
      patient_id,
      patient_age,
      patient_sex,
      doctor_notes,
    } = body;

    const adminClient = createAdminClient();
    const dbClient = adminClient || supabase;

    // Fetch existing case to merge notes
    const { data: existingCase } = await dbClient
      .from("cases")
      .select("*")
      .eq("id", caseId)
      .maybeSingle();

    const existingNotes =
      existingCase?.doctor_notes && typeof existingCase.doctor_notes === "object"
        ? existingCase.doctor_notes
        : {};

    const updatedDoctorNotes = {
      ...existingNotes,
      ...(doctor_notes || {}),
      assigned_doctor: doctor_name || existingNotes.assigned_doctor || undefined,
      doctor_name: doctor_name || existingNotes.doctor_name || undefined,
      clinic_name: clinic_name || existingNotes.clinic_name || undefined,
      clinic_email: clinic_email || existingNotes.clinic_email || undefined,
      is_refinement: is_refinement !== undefined ? is_refinement : existingNotes.is_refinement,
      updatedAt: new Date().toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      }),
    };

    // 2. Try updating database row with full payload
    const updatePayload: Record<string, unknown> = {
      patient_name: patient_name || existingCase?.patient_name,
      doctor_notes: updatedDoctorNotes,
      updated_at: new Date().toISOString(),
    };

    if (clinic_name !== undefined) updatePayload.clinic_name = clinic_name;
    if (clinic_email !== undefined) updatePayload.clinic_email = clinic_email;
    if (patient_id !== undefined) updatePayload.patient_id = patient_id;
    if (patient_age !== undefined) updatePayload.patient_age = patient_age;
    if (patient_sex !== undefined) updatePayload.patient_sex = patient_sex;

    let dbUpdateSuccess = false;
    const { error: updateErr } = await dbClient
      .from("cases")
      .update(updatePayload)
      .eq("id", caseId);

    if (!updateErr) {
      dbUpdateSuccess = true;
    } else {
      console.warn("Primary DB update returned error, attempting fallback:", updateErr.message);
      // Fallback: strip optional columns that might not exist in database schema
      delete updatePayload.clinic_email;
      delete updatePayload.patient_age;
      delete updatePayload.patient_sex;
      const { error: retryErr } = await dbClient
        .from("cases")
        .update(updatePayload)
        .eq("id", caseId);

      if (!retryErr) {
        dbUpdateSuccess = true;
      } else {
        console.warn("Fallback DB update failed, saving core patient_name & notes:", retryErr.message);
        await dbClient
          .from("cases")
          .update({
            patient_name: patient_name || existingCase?.patient_name,
            doctor_notes: updatedDoctorNotes,
            updated_at: new Date().toISOString(),
          })
          .eq("id", caseId);
      }
    }

    // 3. Update manifest.json in Supabase Storage
    try {
      const publicUrl = `https://yrjulcwnabnhgtqebrtn.supabase.co/storage/v1/object/public/treatment-models/${caseId}/manifest.json?t=${Date.now()}`;
      const pubRes = await fetch(publicUrl, { cache: "no-store" });
      let manifest: any = {};
      if (pubRes.ok) {
        manifest = await pubRes.json();
      }

      if (patient_name) manifest.patientName = patient_name.replace(/\s*\[(Upper|Lower|Dual)\]/i, "").trim();
      if (patient_id) manifest.patientId = patient_id;
      if (clinic_name !== undefined) manifest.clinicName = clinic_name || undefined;
      if (clinic_email !== undefined) manifest.clinicEmail = clinic_email || undefined;
      if (doctor_name !== undefined) manifest.doctorName = doctor_name || undefined;
      if (is_refinement !== undefined) manifest.isRefinement = is_refinement;
      if (patient_age !== undefined) manifest.patientAge = patient_age ?? undefined;
      if (patient_sex !== undefined) manifest.patientSex = patient_sex ?? undefined;
      manifest.doctorNotes = updatedDoctorNotes;

      const blob = new Blob([JSON.stringify(manifest, null, 2)], {
        type: "application/json",
      });

      await dbClient.storage
        .from("treatment-models")
        .upload(`${caseId}/manifest.json`, blob, {
          contentType: "application/json",
          cacheControl: "0",
          upsert: true,
        });
    } catch (storageErr) {
      console.warn("Could not update manifest.json in storage:", storageErr);
    }

    return NextResponse.json({
      ok: true,
      case: {
        id: caseId,
        patient_name: patient_name || existingCase?.patient_name,
        clinic_name: clinic_name ?? existingCase?.clinic_name,
        clinic_email: clinic_email ?? existingCase?.clinic_email,
        doctor_name: doctor_name ?? existingNotes.assigned_doctor,
        is_refinement: is_refinement ?? existingNotes.is_refinement,
        patient_id: patient_id ?? existingCase?.patient_id,
        patient_age: patient_age ?? existingCase?.patient_age,
        patient_sex: patient_sex ?? existingCase?.patient_sex,
        doctor_notes: updatedDoctorNotes,
      },
    });
  } catch (err: any) {
    console.error("Error in case update API route:", err);
    return NextResponse.json(
      { error: err?.message || "Internal server error." },
      { status: 500 }
    );
  }
}

export async function POST(
  req: Request,
  props: { params: Promise<{ caseId: string }> }
) {
  return PATCH(req, props);
}

export async function DELETE(
  _req: Request,
  props: { params: Promise<{ caseId: string }> }
) {
  try {
    const params = await props.params;
    const { caseId } = params;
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

    const adminClient = createAdminClient();
    const dbClient = adminClient || supabase;

    // Verify ownership before deleting DB row or storage files
    const { data: existing } = await dbClient
      .from("cases")
      .select("id, dentist_id")
      .eq("id", caseId)
      .maybeSingle();

    if (existing && existing.dentist_id && existing.dentist_id !== user.id) {
      return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    }

    // 1. Delete database row
    const { error: dbErr } = await dbClient.from("cases").delete().eq("id", caseId);
    if (dbErr) {
      return NextResponse.json({ error: dbErr.message }, { status: 500 });
    }

    // 2. Purge all associated 3D model files from Supabase Storage so deleted cases never leave orphan GBs
    let deletedFiles = 0;
    try {
      const storageClient = adminClient || supabase;
      const listAndCollect = async (prefix: string): Promise<string[]> => {
        const collected: string[] = [];
        let offset = 0;
        const limit = 1000;
        while (true) {
          const { data, error } = await storageClient.storage
            .from("treatment-models")
            .list(prefix, { limit, offset });
          if (error || !data || data.length === 0) break;
          for (const item of data) {
            const fullPath = `${prefix}/${item.name}`;
            if (item.id === null) {
              collected.push(...(await listAndCollect(fullPath)));
            } else {
              collected.push(fullPath);
            }
          }
          if (data.length < limit) break;
          offset += limit;
        }
        return collected;
      };

      const filePaths = await listAndCollect(caseId);
      for (let i = 0; i < filePaths.length; i += 50) {
        const batch = filePaths.slice(i, i + 50);
        const { error: rmErr } = await storageClient.storage
          .from("treatment-models")
          .remove(batch);
        if (!rmErr) deletedFiles += batch.length;
      }
    } catch (storageErr) {
      console.warn("Storage cleanup warning while deleting case:", storageErr);
    }

    return NextResponse.json({ ok: true, deletedFiles });
  } catch (err: any) {
    console.error("Error in case delete API route:", err);
    return NextResponse.json(
      { error: err?.message || "Internal server error." },
      { status: 500 }
    );
  }
}

