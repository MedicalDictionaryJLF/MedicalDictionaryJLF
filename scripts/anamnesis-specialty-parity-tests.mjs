import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { installSpecialtyParity, refreshSpecialtyParity, calculateBmi } from "../assets/js/anamnesis/specialty-parity.js";

assert.equal(calculateBmi("80","200"),"20.0");
assert.equal(calculateBmi("72,5","170"),"25.1");
for (const v of ["", "0", "-1", "invalid"]) assert.equal(calculateBmi(v,170),"");
const dom=new JSDOM(readFileSync(new URL("../index.html",import.meta.url),"utf8"));
const doc=dom.window.document;
const reference=doc.getElementById("anamnesis-form");
assert.ok(reference.querySelector(".anam-spl-findings"));
for(const [type,weight,height,bmi,anchor,prefix] of [
  ["pediatrics","ped_vital_weight","ped_vital_height","ped_vital_bmi","ped_spl_head","ped_struct_"],
  ["psychiatry","psych_vital_weight","psych_vital_height","psych_vital_bmi","psych_spg_vitals","psych_struct_"],
  ["obstetric","ob_ws_weight","ob_ws_height","ob_ws_calculated_bmi","ob_ws_consciousness","ob_struct_"]
]){
  const form=doc.createElement("form");
  form.innerHTML='<div class="anam-section"><input name="ident_full_name"></div><div class="anam-section"><input name="chief_complaint"></div><div class="anam-section"><h3>Physical</h3><div class="anam-grid"><input name="'+anchor+'">'+(type==="psychiatry"?"":'<input name="'+weight+'"><input name="'+height+'">')+'</div></div>';
  doc.body.append(form);
  installSpecialtyParity(form,type,reference);
  installSpecialtyParity(form,type,reference);
  assert.equal(form.querySelectorAll("[data-specialty-regions]").length,1);
  assert.equal(form.querySelectorAll('[name="'+bmi+'"]').length,1);
  form.elements.namedItem(weight).value="60";
  form.elements.namedItem(height).value="150";
  refreshSpecialtyParity(form,type);
  assert.equal(form.elements.namedItem(bmi).value,"26.7");
  form.elements.namedItem(height).value="";
  refreshSpecialtyParity(form,type);
  assert.equal(form.elements.namedItem(bmi).value,"");
  const status=form.querySelector('input[name="'+prefix+'spl_head_status"][value="abnormal"]');
  const normal=form.querySelector('input[name="'+prefix+'spl_head_status"][value="normal"]');
  const wrap=form.querySelector('[id="'+prefix+'spl-head-abnormal"]');
  assert.ok(status&&normal&&wrap);
  assert.ok(wrap.classList.contains("hidden"));
  status.checked=true;status.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  assert.ok(!wrap.classList.contains("hidden"));
  const finding=wrap.querySelector("input[type=checkbox]");finding.checked=true;
  normal.checked=true;normal.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  assert.ok(wrap.classList.contains("hidden"));assert.ok(finding.checked);
  assert.equal(reference.querySelector('input[name="spl_head_status"]:checked'),null);
  form.remove();
}
console.log("Specialty anamnesis component tests passed");
