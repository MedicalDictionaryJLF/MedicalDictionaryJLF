// Compatibility helpers for older specialty callers. The reviewed CSV is the
// authoritative question bank; callers must supply the loaded prompt map.
export function normalizeSpecialtyQuestionKey(name){
  return String(name || "").trim().toLowerCase()
    .replace(/^ob_(preg|fetus|baby|visit|test|med|allergy|procedure)_\d+_/, "ob_$1_")
    .replace(/^(ped|psych|ob)_struct_/, "$1_")
    .replace(/_\d+$/, "");
}
export function specialtyPrompt(name, labels, clinical = false, prompts = new Map()){
  return prompts.get(String(name || "").trim().toLowerCase())
    || prompts.get(normalizeSpecialtyQuestionKey(name)) || null;
}
export function specialtyTopic(){ return null; }
