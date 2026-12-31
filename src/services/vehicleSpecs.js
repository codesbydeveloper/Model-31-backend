/**
 * Vehicle specs (towing, packages, features, MPG, horsepower, warranty) may only come from
 * the inventory row. Anything else is answered with "our team will confirm that."
 */

function fold(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

const SPEC_CONFIRM_EN = "Our team will confirm that.";
const SPEC_CONFIRM_ES = "Nuestro equipo le confirma eso.";

const SPECS = [
  {
    key: "towing", en: "Towing", es: "Remolque",
    fields: ["towing_capacity", "towingCapacity", "towing"],
    re: /\b(tow(?:s|ing|ed)?|towable|payload|hauling capacity|remolc\w*|remolque|capacidad de carga|arrastrar)\b/,
  },
  {
    key: "mpg", en: "Fuel economy", es: "Rendimiento",
    fields: ["mpg", "fuel_economy", "fuelEconomy", "city_mpg", "highway_mpg"],
    re: /\b(mpg|miles per gallon|gas mileage|fuel (?:economy|efficiency|consumption|usage)|fuel[- ]efficient|good on gas|great on gas|saves? (?:on )?gas|millas por galon|rendimiento de (?:gasolina|combustible)|consumo de (?:gasolina|combustible)|ahorr\w* (?:de )?gasolina|eficiencia de combustible)\b/,
  },
  {
    key: "horsepower", en: "Horsepower", es: "Potencia",
    fields: ["horsepower", "hp"],
    re: /\b(horsepower|horse power|\d+\s?hp|hp|torque|caballos de fuerza|caballos|potencia)\b/,
  },
  {
    key: "engine", en: "Engine", es: "Motor",
    fields: ["engine", "engine_type", "engineType", "transmission", "drivetrain"],
    re: /\b(engines?|cylinders?|v-?[468]|turbo\w*|ecoboost|transmission|drivetrain|all[- ]wheel drive|four[- ]wheel drive|front[- ]wheel drive|rear[- ]wheel drive|awd|4wd|4x4|fwd|rwd|motor|cilindros|transmision|traccion)\b/,
  },
  {
    key: "packages", en: "Packages", es: "Paquetes",
    fields: ["packages", "options", "option_packages"],
    re: /\b(packages?|trim options|factory options|optional equipment|paquetes?)\b/,
  },
  {
    key: "warranty", en: "Warranty", es: "Garantía",
    fields: ["warranty", "warranty_info", "warrantyInfo"],
    re: /\b(warrant(?:y|ies)|garantias?)\b/,
  },
  {
    key: "features", en: "Features", es: "Características",
    fields: ["features", "equipment", "specs", "specifications"],
    re: /\b(features?|specs?|specifications?|amenities|equipment|equipped|sunroof|moonroof|panoramic roof|leather|heated seats?|cooled seats?|ventilated seats?|power seats?|third[- ]row|3rd row|seating|seats (?:\d|five|six|seven|eight)|how many (?:seats|people|passengers)|carplay|android auto|bluetooth|touch ?screen|infotainment|navigation|gps|backup camera|back-?up camera|rear-?view camera|rear camera|360 camera|cruise control|lane[- ](?:keep\w*|departure|assist)|blind[- ]spot|collision (?:avoidance|warning|mitigation)|co-?pilot ?360|safety sense|safety (?:tech\w*|systems?|ratings?|features?)|safety|audio system|sound system|premium audio|speakers|keyless|remote start|push[- ]button start|alloy wheels|cargo (?:space|room|capacity)|legroom|headroom|tech(?:nology)?|caracteristicas?|especificaciones|equipamiento|equipado|quemacocos|techo (?:solar|corredizo|panoramico)|asientos?|cuero|piel|camara de reversa|camara trasera|pantalla|navegacion|seguridad|crucero)\b/,
  },
];

const SHOPPING_NEED_RE =
  /\b(recommend|suggest|looking for (?:a |an |some|something)|i need (?:a |an |some|something)|i want (?:a |an |some|something)|what (?:do you|cars|vehicles|trucks|suvs)|which (?:cars|vehicles|trucks|suvs)|something (?:that|good|for|with)|recomiend\w*|busco (?:un|una|algo)|necesito (?:un|una|algo))\b/;
const ABOUT_ONE_RE =
  /\b(it|its|it's|this|that|these|those|them|they|both|either|the (?:car|truck|suv|van|vehicle|model)|ese|esa|este|esta|ambos|tiene)\b/;
const NOT_SPEC_RE =
  /\b(know the features|already know|don'?t care about|skip the|ya se|for (?:your|my) (?:safety|security)|safety reasons|por seguridad|finance package|financing package|payment|warranty deed)\b/;

function specKeys(text) {
  const src = fold(text);
  return SPECS.filter((s) => s.re.test(src)).map((s) => s.key);
}

/** The caller is asking for a spec of a particular car. */
function asksSpec(text, { namesCar = false } = {}) {
  const src = fold(text);
  if (!src || NOT_SPEC_RE.test(src)) return false;
  const keys = specKeys(src).filter((k) => k !== "warranty");
  if (!keys.length) return false;
  if (SHOPPING_NEED_RE.test(src) && !namesCar) return false;
  if (/\b(do you (?:guys |all )?have|have you got|got any|you got any|tienen)\b/.test(src) && !namesCar && !ABOUT_ONE_RE.test(src)) {
    return false;
  }
  const asks = /\?|¿|\b(what|how|does|do|is|are|can|could|tell me|know|details?|info\w*|about|compare|which|any|que|como|cuant\w*|tiene|trae|viene|cual|digame|saber)\b/.test(src);
  if (!asks) return false;
  return namesCar || ABOUT_ONE_RE.test(src) || keys.some((k) => k !== "features") ||
    /\b(features?|specs?|specifications?|caracteristicas?|especificaciones)\b/.test(src);
}

function fieldValue(row, field) {
  const v = row?.[field];
  if (v == null) return "";
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean).join(", ");
  if (typeof v === "object") return Object.entries(v).filter(([, x]) => x).map(([k, x]) => `${k} ${x}`).join(", ");
  return String(v).trim();
}

/** Spec values stored on an inventory row. */
function specFacts(row) {
  const out = {};
  if (row?.specFacts && typeof row.specFacts === "object") return { ...row.specFacts };
  for (const s of SPECS) {
    for (const f of s.fields) {
      const v = fieldValue(row, f);
      if (v && v !== "0" && v !== "[]" && v !== "{}") {
        out[s.key] = v;
        break;
      }
    }
  }
  return out;
}

/** Answer a spec question from inventory data, or say the team will confirm it. */
function specAnswer(text, row, lang = "en") {
  const es = lang === "es";
  const keys = specKeys(text);
  const facts = specFacts(row);
  const known = keys.filter((k) => facts[k]);
  const lines = known.map((k) => {
    const s = SPECS.find((x) => x.key === k);
    return `${es ? s.es : s.en}: ${facts[k].replace(/[.!?]+$/, "")}.`;
  });
  if (!known.length || known.length < keys.length) {
    const wantsText = /\bbefore\b[\s\S]{0,48}\b(?:come in|coming in|appointment|visit)\b|\btext (?:them|me|the features)\b/i.test(String(text || ""));
    if (wantsText && keys.includes("features") && !known.includes("features")) {
      lines.push(es
        ? "Nuestro equipo confirma las características y se las puede enviar por texto."
        : "Our team will confirm the features and can text them to you.");
    } else {
      lines.push(es ? SPEC_CONFIRM_ES : SPEC_CONFIRM_EN);
    }
  }
  return lines.join(" ");
}

const TEXT_SPEC_NAMES = {
  towing: ["the towing capacity", "la capacidad de remolque"],
  mpg: ["the fuel economy", "el rendimiento de gasolina"],
  horsepower: ["the horsepower", "la potencia"],
  engine: ["the engine details", "los detalles del motor"],
  packages: ["the packages", "los paquetes"],
  warranty: ["the warranty", "la garantía"],
  features: ["the features", "las características"],
};

/** "Our team will confirm the towing capacity." for SMS and email. */
function textSpecConfirm(text, row, lang = "en") {
  const es = lang === "es";
  const facts = specFacts(row);
  const keys = specKeys(text).filter((k) => !facts[k]).slice(0, 2);
  if (!keys.length) return es ? SPEC_CONFIRM_ES : SPEC_CONFIRM_EN;
  const what = keys.map((k) => TEXT_SPEC_NAMES[k][es ? 1 : 0]).join(es ? " y " : " and ");
  return es ? `Nuestro equipo le confirma ${what}.` : `Our team will confirm ${what}.`;
}

const CLAIM_EXTRA_RE =
  /\b(comes? (?:packed |loaded |standard |equipped )?with|comes? equipped|packed with|loaded with|equipped with|includes? (?:a|an|the|some|several|many|features)|boasts?|features (?:a|an|the)|(?:spacious|roomy|comfortable|luxurious|premium|upscale|modern) (?:interior|cabin|seating|ride)|smooth ride|powerful|pounds|lbs|viene con|cuenta con|incluye|equipad[oa] con|interior (?:amplio|espacioso)|libras)\b/;
const HEDGE_RE =
  /\b(confirm\w*|verify|check (?:on|that|with|the)|look into|don'?t have|do not have|not sure|can'?t (?:say|confirm|provide|share)|cannot|unable|team (?:will|can)|our team|in person|go over|walk you through|show you|ask our|no tengo|no se|nuestro equipo|en persona|verificar|revisar|mostrar\w*)\b/;
const BUYER_NEED_RE =
  /\b(you(?:'re| are)? (?:looking|need|want|prefer|value|care)|you (?:need|want|prefer)|important to you|matters? (?:most )?to you|what (?:features|you)|if you (?:need|want|plan|like)|for (?:your|you)|your (?:needs|priorities|commute|family)|most important|think about|consider|focus on|start with|priorit\w*|depend\w*|si (?:necesita|busca|quiere)|lo que (?:necesita|busca|le importa)|le importa|para usted|sus necesidades)\b/;
const NON_VEHICLE_RE = /\b(trade|apprais|intercambio|documents?|paperwork|license|registration|financ\w*|lenders?|prestamistas|appointment|cita|test drive|prueba de manejo)\b/;

/** One clause that states a vehicle spec. */
function specClaim(clause) {
  const src = fold(clause);
  if (!src.trim() || /\?\s*$/.test(src)) return false;
  const named = SPECS.some((s) => s.key !== "warranty" && s.re.test(src));
  const extra = CLAIM_EXTRA_RE.test(src);
  if (!named && !extra) return false;
  if (HEDGE_RE.test(src) || BUYER_NEED_RE.test(src)) return false;
  if (!named && NON_VEHICLE_RE.test(src)) return false;
  if (!named && /\b(comes? with|incluye|includes?|viene con)\b/.test(src) && /\b(fees?|tax|price|precio|impuestos)\b/.test(src)) return false;
  return true;
}

function clauses(sentence) {
  return String(sentence).split(/;\s*|,?\s+(?:but|while|whereas|pero|mientras que)\s+/i);
}

function claimsSpec(sentence, row = null) {
  const facts = specFacts(row);
  const src = fold(sentence);
  const keys = specKeys(src);
  const stored = Object.entries(facts).filter(([, v]) => src.includes(fold(v)));
  if (stored.length && keys.every((k) => facts[k] && src.includes(fold(facts[k])))) return false;
  if (/\?\s*$/.test(String(sentence).trim())) return false;
  return clauses(sentence).some(specClaim);
}

/** Replace spec claims that are not in the inventory data. */
function enforceSpecFacts(text, row = null, lang = "") {
  const src = String(text || "");
  if (!src) return { text: src, removed: 0 };
  if (src.includes("\n")) {
    // Keep email paragraphs and the sign-off on their own lines.
    let removed = 0;
    const lines = src.split("\n").map((line) => {
      if (!line.trim()) return line;
      const res = enforceSpecFacts(line, row, lang);
      if (!res.removed) return line;
      removed += res.removed;
      return res.text;
    });
    return { text: removed ? lines.join("\n") : src, removed };
  }
  const parts = src.split(/(?<=[.!?])\s+/);
  let removed = 0;
  const out = [];
  for (const sentence of parts) {
    if (!claimsSpec(sentence, row)) {
      out.push(sentence);
      continue;
    }
    removed += 1;
    const head = sentence.split(/,\s*(?:and\s+|y\s+)?|\s+(?:and|y)\s+(?=(?:offers|comes|has|includes|features|ofrece|tiene|viene|cuenta)\b)/i);
    const facts = [];
    for (const piece of head) {
      if (specClaim(piece)) break;
      facts.push(piece);
    }
    const kept = facts.join(", ").replace(/[.!?]+$/, "");
    if (/\$\s?\d|\d[\d,]*\s*(?:miles|millas)\b/i.test(kept) && !claimsSpec(kept, row) &&
        /\b(is|are|has|have|costs?|es|esta|tiene|cuesta)\b|'s\b/i.test(kept)) out.push(`${kept}.`);
    if (removed > 1) continue;
    const es = lang ? lang === "es" : /[ñáéíóú¿¡]|\b(el|la|los|las|tiene|cuenta|viene|nuestro|usted)\b/i.test(sentence);
    out.push(es ? SPEC_CONFIRM_ES : SPEC_CONFIRM_EN);
  }
  if (!removed) return { text: src, removed };
  // Drop a second "team will confirm" sentence that followed the removed claim.
  const confirmRe = /(team (?:will|can) confirm|equipo (?:le |se lo )?confirma)/i;
  let seen = false;
  const kept = out.filter((s) => {
    if (!confirmRe.test(s)) return true;
    if (seen) return false;
    seen = true;
    return true;
  });
  return { text: kept.join(" "), removed };
}

module.exports = {
  SPEC_CONFIRM_EN,
  SPEC_CONFIRM_ES,
  specKeys,
  asksSpec,
  specFacts,
  specAnswer,
  textSpecConfirm,
  claimsSpec,
  enforceSpecFacts,
};
