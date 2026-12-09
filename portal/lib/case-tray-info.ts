export interface TrayBreakdownCase {
  patient_name: string;
  total_stages: number;
  upper_stages?: number | null;
  lower_stages?: number | null;
  is_refinement?: boolean | null;
  doctor_notes?: {
    is_refinement?: boolean;
    aligner_counts?: {
      upper: number;
      lower: number;
      total: number;
      is_unequal: boolean;
      templates?: number;
      upper_templates?: number;
      lower_templates?: number;
    };
    [key: string]: unknown;
  } | null;
}

export interface CachedArchCounts {
  upper: number;
  lower: number;
  total: number;
  isUnequal: boolean;
  templates?: number;
  upperTemplates?: number;
  lowerTemplates?: number;
}

export interface CaseTrayInfo {
  upper: number;
  lower: number;
  total: number;
  upperTemplates: number;
  lowerTemplates: number;
  totalTemplates: number;
  hasExplicitTemplates: boolean;
  isUnequal: boolean;
  isSingle: boolean;
  archType: "upper" | "lower" | "dual";
  archBadgeText: string;
  stepperCenterText: string;
  stepperFinalText: string;
  metadataBadgeText: string;
  templateBadgeText: string;
  prescriptionText: string;
}

function resolveTemplateBreakdown(
  item: TrayBreakdownCase,
  archType: "upper" | "lower" | "dual",
  cachedCounts?: CachedArchCounts
): {
  upperTemplates: number;
  lowerTemplates: number;
  totalTemplates: number;
  hasExplicitTemplates: boolean;
} {
  const ac = item.doctor_notes?.aligner_counts;
  const rawUpperT = ac?.upper_templates ?? cachedCounts?.upperTemplates;
  const rawLowerT = ac?.lower_templates ?? cachedCounts?.lowerTemplates;
  const rawTotalT = ac?.templates ?? cachedCounts?.templates;

  if (rawUpperT != null || rawLowerT != null) {
    const uT = Math.max(0, rawUpperT ?? (archType === "lower" ? 0 : rawTotalT != null ? Math.min(1, rawTotalT) : 0));
    const lT = Math.max(0, rawLowerT ?? (archType === "upper" ? 0 : rawTotalT != null ? Math.max(0, rawTotalT - uT) : 0));
    return {
      upperTemplates: uT,
      lowerTemplates: lT,
      totalTemplates: uT + lT,
      hasExplicitTemplates: true,
    };
  }

  if (rawTotalT != null) {
    const t = Math.max(0, rawTotalT);
    if (archType === "upper") {
      return { upperTemplates: t, lowerTemplates: 0, totalTemplates: t, hasExplicitTemplates: true };
    }
    if (archType === "lower") {
      return { upperTemplates: 0, lowerTemplates: t, totalTemplates: t, hasExplicitTemplates: true };
    }
    const uT = t >= 2 ? 1 : t === 1 ? 1 : 0;
    const lT = t >= 2 ? t - uT : 0;
    return { upperTemplates: uT, lowerTemplates: lT, totalTemplates: t, hasExplicitTemplates: true };
  }

  // Clinical default when manifest/DB hasn't explicitly persisted template count yet:
  // refinement = 0 templates; single-arch = 1 template; dual-arch = 2 templates (1 upper + 1 lower)
  const isRefinement = Boolean(item.is_refinement ?? item.doctor_notes?.is_refinement);
  if (isRefinement) {
    return { upperTemplates: 0, lowerTemplates: 0, totalTemplates: 0, hasExplicitTemplates: false };
  }
  if (archType === "upper") {
    return { upperTemplates: 1, lowerTemplates: 0, totalTemplates: 1, hasExplicitTemplates: false };
  }
  if (archType === "lower") {
    return { upperTemplates: 0, lowerTemplates: 1, totalTemplates: 1, hasExplicitTemplates: false };
  }
  return { upperTemplates: 1, lowerTemplates: 1, totalTemplates: 2, hasExplicitTemplates: false };
}

function formatTemplateBadge(totalTemplates: number, upperTemplates: number, lowerTemplates: number): string {
  if (totalTemplates <= 0) return "0 Templates";
  if (totalTemplates === 1) {
    if (upperTemplates === 1 && lowerTemplates === 0) return "1 Template (Upper)";
    if (lowerTemplates === 1 && upperTemplates === 0) return "1 Template (Lower)";
    return "1 Template";
  }
  if (upperTemplates > 0 && lowerTemplates > 0) {
    return `${totalTemplates} Templates (${upperTemplates}U + ${lowerTemplates}L)`;
  }
  return `${totalTemplates} Templates`;
}

export function getCaseTrayInfo(
  item: TrayBreakdownCase,
  cachedCounts?: CachedArchCounts
): CaseTrayInfo {
  const stages = item.total_stages || 1;

  const rawUpper =
    item.upper_stages ??
    item.doctor_notes?.aligner_counts?.upper ??
    cachedCounts?.upper;
  const rawLower =
    item.lower_stages ??
    item.doctor_notes?.aligner_counts?.lower ??
    cachedCounts?.lower;

  const hasBoth = rawUpper != null && rawUpper > 0 && rawLower != null && rawLower > 0;

  const isUpperOnly = !hasBoth && (item.patient_name.includes("[Upper]") || (rawUpper != null && rawUpper > 0 && rawLower === 0));
  const isLowerOnly = !hasBoth && (item.patient_name.includes("[Lower]") || (rawLower != null && rawLower > 0 && rawUpper === 0));

  if (isUpperOnly) {
    const upper = rawUpper || stages;
    const tpl = resolveTemplateBreakdown(item, "upper", cachedCounts);
    const tplPhrase = tpl.totalTemplates > 0
      ? ` + ${tpl.totalTemplates} ${tpl.totalTemplates === 1 ? "Template" : "Templates"}`
      : "";
    return {
      upper,
      lower: 0,
      total: upper,
      ...tpl,
      isUnequal: false,
      isSingle: true,
      archType: "upper",
      archBadgeText: `Upper Arch (${upper} Trays)`,
      stepperCenterText: `Upper Arch Alignment • ${upper} Trays`,
      stepperFinalText: `Stage ${String(upper).padStart(2, "0")} (Final)`,
      metadataBadgeText: `${upper} Aligner Trays (Upper Arch Only)`,
      templateBadgeText: formatTemplateBadge(tpl.totalTemplates, tpl.upperTemplates, tpl.lowerTemplates),
      prescriptionText: `${upper} ${upper === 1 ? "Aligner" : "Aligners"}${tplPhrase} (Upper Arch Only)`,
    };
  }

  if (isLowerOnly) {
    const lower = rawLower || stages;
    const tpl = resolveTemplateBreakdown(item, "lower", cachedCounts);
    const tplPhrase = tpl.totalTemplates > 0
      ? ` + ${tpl.totalTemplates} ${tpl.totalTemplates === 1 ? "Template" : "Templates"}`
      : "";
    return {
      upper: 0,
      lower,
      total: lower,
      ...tpl,
      isUnequal: false,
      isSingle: true,
      archType: "lower",
      archBadgeText: `Lower Arch (${lower} Trays)`,
      stepperCenterText: `Lower Arch Alignment • ${lower} Trays`,
      stepperFinalText: `Stage ${String(lower).padStart(2, "0")} (Final)`,
      metadataBadgeText: `${lower} Aligner Trays (Lower Arch Only)`,
      templateBadgeText: formatTemplateBadge(tpl.totalTemplates, tpl.upperTemplates, tpl.lowerTemplates),
      prescriptionText: `${lower} ${lower === 1 ? "Aligner" : "Aligners"}${tplPhrase} (Lower Arch Only)`,
    };
  }

  // Dual-arch case: inspect columns, doctor_notes, and cached manifest
  const upper = rawUpper ?? stages;
  const lower = rawLower ?? stages;

  const isUnequal = upper > 0 && lower > 0 && upper !== lower;
  const total = upper + lower;
  const tpl = resolveTemplateBreakdown(item, "dual", cachedCounts);
  const tplPhrase = tpl.totalTemplates > 0
    ? ` + ${tpl.totalTemplates} ${tpl.totalTemplates === 1 ? "Template" : "Templates"}`
    : "";

  if (isUnequal) {
    return {
      upper,
      lower,
      total,
      ...tpl,
      isUnequal: true,
      isSingle: false,
      archType: "dual",
      archBadgeText: `Dual-Arch (U: ${upper} · L: ${lower})`,
      stepperCenterText: `Dual-Arch (Unequal) • Upper: ${upper} Trays | Lower: ${lower} Trays`,
      stepperFinalText: `Stage ${String(Math.max(upper, lower)).padStart(2, "0")} (Final)`,
      metadataBadgeText: `${total} Total Trays (Upper: ${upper} · Lower: ${lower})`,
      templateBadgeText: formatTemplateBadge(tpl.totalTemplates, tpl.upperTemplates, tpl.lowerTemplates),
      prescriptionText: `${total} Aligners (Upper: ${upper} · Lower: ${lower})${tplPhrase}`,
    };
  }

  // Equal dual-arch
  return {
    upper,
    lower,
    total,
    ...tpl,
    isUnequal: false,
    isSingle: false,
    archType: "dual",
    archBadgeText: `Dual-Arch (${total} Trays)`,
    stepperCenterText: `Dual-Arch Alignment • ${upper} Trays Each (${total} Total)`,
    stepperFinalText: `Stage ${String(stages).padStart(2, "0")} (Final)`,
    metadataBadgeText: `${total} Total Trays (${upper} Upper + ${lower} Lower)`,
    templateBadgeText: formatTemplateBadge(tpl.totalTemplates, tpl.upperTemplates, tpl.lowerTemplates),
    prescriptionText: `${total} Aligners (${upper} Upper + ${lower} Lower)${tplPhrase}`,
  };
}

export function buildWhatsAppShareText({
  patientName,
  patientId,
  stages,
  metadataBadgeText,
  templateCount,
  templateBadgeText,
  archBadgeText,
  clinicName,
  doctorName,
  brandName,
  shareUrl,
}: {
  patientName: string;
  patientId?: string | null;
  stages: number;
  metadataBadgeText?: string;
  templateCount?: number;
  templateBadgeText?: string;
  archBadgeText?: string;
  clinicName?: string | null;
  doctorName?: string | null;
  brandName?: string | null;
  shareUrl: string;
}): string {
  const brandHeader = brandName ? `${brandName} 3D Treatment Progression` : "Orthodontic 3D Treatment Progression";
  const lines: string[] = [
    `🦷 *${brandHeader}*`,
    `*Patient:* ${patientName}${patientId ? ` (#${patientId})` : ""}`,
  ];

  if (doctorName) {
    const cleanDoc = doctorName.trim().toLowerCase().startsWith("dr.") ? doctorName.trim() : `Dr. ${doctorName.trim()}`;
    lines.push(`*Doctor:* ${cleanDoc}`);
  }
  if (clinicName) {
    lines.push(`*Clinic:* ${clinicName}`);
  }
  if (metadataBadgeText) {
    lines.push(`*Prescription:* ${metadataBadgeText}`);
  }
  if (templateCount && templateCount > 0) {
    lines.push(
      `*Templates:* ${templateBadgeText || `${templateCount} ${templateCount === 1 ? "Template" : "Templates"}`} (counts as ${templateCount} extra ${templateCount === 1 ? "tray" : "trays"})`
    );
  }
  if (stages) {
    lines.push(`*Stages:* ${stages} Stages${archBadgeText ? ` (${archBadgeText})` : ""}`);
  }

  lines.push(
    ``,
    `🔗 *Interactive 3D Progression Link:*`,
    `${shareUrl}`,
    ``,
    `_Open in your browser to inspect 3D tooth movements, aligner stages & attachments._`
  );

  return lines.join("\n");
}

export function getWhatsAppShareUrl({
  text,
  phoneNumber,
}: {
  text: string;
  phoneNumber?: string;
}): string {
  const encodedText = encodeURIComponent(text);
  const cleanPhone = (phoneNumber || "").replace(/[^\d]/g, "");
  if (cleanPhone) {
    return `https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodedText}`;
  }
  return `https://api.whatsapp.com/send?text=${encodedText}`;
}

