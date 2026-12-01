// Internal/Surgery is the source of the shared clinical worksheet components.
// Keep original specialty fields and notes; additional controls have isolated IDs.
const installed = new WeakSet();
const REGION_NAMES = ["head","neck","resp","cv","abd","limbs","spine"];
const BMI = {
  pediatrics: ["ped_vital_weight","ped_vital_height","ped_vital_bmi"],
  psychiatry: ["psych_vital_weight","psych_vital_height","psych_vital_bmi"],
  obstetric: ["ob_ws_weight","ob_ws_height","ob_ws_calculated_bmi"]
};
export function calculateBmi(weight,height){
  const n=x=>Number(String(x??"").trim().replace(",","."));
  const w=n(weight),h=n(height);
  return Number.isFinite(w)&&Number.isFinite(h)&&w>0&&h>0?(w/(h/100)**2).toFixed(1):"";
}
const field=(form,name)=>form.querySelector('[name="'+name+'"]');
const section=(form,name)=>field(form,name)?.closest(".anam-section");
function element(doc,tag,copy="",className=""){
  const node=doc.createElement(tag);node.textContent=copy;node.className=className;return node;
}
function makeSection(form,title,anchor){
  const host=element(form.ownerDocument,"div","","anam-section");
  host.append(element(form.ownerDocument,"h3",title));
  if(anchor)anchor.after(host);else form.append(host);
  return host;
}
function cleanClone(source,prefix){
  const node=source.cloneNode(true);
  node.querySelectorAll(".anam-question-help-button").forEach(n=>n.remove());
  node.querySelectorAll(".anam-question-control-wrap").forEach(n=>n.replaceWith(...n.childNodes));
  node.querySelectorAll(".anam-repeater-body").forEach(n=>n.replaceChildren());
  for(const n of [node,...node.querySelectorAll("*")]){
    delete n.dataset.anamQuestionReady;
    delete n.dataset.bound;
    n.classList.remove("anam-question-anchor","anam-question-inline-label","anam-question-labelled-point","anamnesis-section-started");
    if(n.id)n.id=prefix+n.id;
    if(n.hasAttribute("for"))n.setAttribute("for",prefix+n.getAttribute("for"));
    if(n.hasAttribute("name")){
      const name=n.name;
      if(!n.dataset.anamQuestionKey)n.dataset.anamQuestionKey=name;
      n.name=prefix+name;
      if(n.matches('input[type="radio"],input[type="checkbox"]')){
        n.defaultChecked=false;n.checked=false;
      }else if(n.matches("input,textarea")){n.defaultValue="";n.value="";}
      else if(n.matches("select"))n.selectedIndex=0;
    }
  }
  return node;
}
function addClone(host,source,prefix){
  if(!host||!source)return null;
  const copy=cleanClone(source,prefix);host.append(copy);return copy;
}
function input(doc,name,label){
  const n=element(doc,"input");n.name=name;n.placeholder=label;n.setAttribute("aria-label",label);return n;
}
function addBmi(form,type){
  const names=BMI[type],doc=form.ownerDocument;
  if(field(form,names[2]))return;
  if(type==="psychiatry"){
    const host=section(form,"psych_spg_vitals");if(!host)return;
    const grid=element(doc,"div","","anam-grid");
    for(const [key,label] of [["bp","Blood pressure (mmHg)"],["hr","Heart rate (/min)"],["rr","Respiratory rate (/min)"],["temp","Temperature (C)"],["spo2","SpO2 (%)"],["weight","Weight (kg)"],["height","Height (cm)"]]){
      grid.append(input(doc,"psych_vital_"+key,label));
    }
    host.append(grid);
  }
  const height=field(form,names[1]),weight=field(form,names[0]);
  if(!height||!weight)return;
  const bmi=input(doc,names[2],"BMI (kg/m2)");
  bmi.readOnly=true;bmi.dataset.anamDerived="bmi";bmi.dataset.anamKey="anam_bmi_kg_m2";
  const host=height.closest(".anam-grid")||height.closest(".anam-ob-field")||height.parentElement;
  if(type==="obstetric"){
    const row=element(doc,"div","","anam-row");
    row.append(element(doc,"span","Calculated BMI (current measurements)"),bmi);
    row.append(element(doc,"small","Current pregnancy BMI is not pre-pregnancy BMI.","muted"));
    host.after(row);
  }else{
    host.append(bmi);
    if(type==="pediatrics")host.after(element(doc,"small","Interpret BMI using age- and sex-specific growth references, not adult cutoffs.","muted"));
  }
}
function addRegionalExam(form,type,reference,prefix){
  const source=reference.querySelector(".anam-spl-findings");
  if(!source)return;
  const findings=cleanClone(source,prefix);
  findings.dataset.specialtyRegions=prefix;
  let host;
  if(type==="pediatrics"){
    host=section(form,"ped_spl_head");if(!host)return;
    const mapping={
      head:["ped_spl_head","ped_spl_cranial_nerves","ped_spl_eyes","ped_spl_ears_nose","ped_spl_mouth_pharynx"],
      neck:["ped_spl_neck"],thorax:["ped_spl_thorax"],
      abdomen:["ped_spl_abdomen"],limbs:["ped_spl_limbs","ped_spl_pulses_upper","ped_spl_pulses_lower"],spine:["ped_spine_notes","ped_spine_mobility"]
    };
    for(const [region,names] of Object.entries(mapping)){
      const group=findings.querySelector('[data-spl-region="'+region+'"]');
      const controls=names.map(n=>field(form,n)).filter(Boolean);
      if(!group||!controls.length)continue;
      group.querySelectorAll("textarea").forEach(n=>n.remove());
      for(const control of controls)group.append(control.closest(".anam-question-control-wrap")||control);
    }
    host.append(findings);
  }else{
    const anchor=type==="psychiatry"?section(form,"psych_spg_vitals"):section(form,"ob_ws_consciousness");
    host=makeSection(form,"Status Praesens Localis (SPL)",anchor);
    const devices=source.closest(".anam-section")?.querySelector(":scope > .anam-grid");
    if(devices){host.append(element(form.ownerDocument,"strong","Medical Devices / Lines / Catheters"));addClone(host,devices,prefix);}
    host.append(findings);
  }
}
function addRepeater(host,reference,id,prefix,register){
  const source=reference.querySelector('[id="'+id+'"]')?.closest(".anam-repeater");
  if(!source||!host)return;
  const copy=addClone(host,source,prefix);
  if(copy)register(id,prefix);
}
function addMedicalHistory(form,type,reference,prefix,register){
  const pmh=type==="pediatrics"?section(form,"ped_planned_op"):type==="psychiatry"?section(form,"psych_pmh_operations"):section(form,"ob_pmh_chronic");
  if(pmh){
    const original=reference.querySelector("#pmh-anesthesia-wrap");
    const parent=original?.parentElement;
    if(parent){
      const previous=field(reference,"pmh_previous_operations")?.closest(".anam-row");
      addClone(pmh,previous,prefix);
      const anesthesia=addClone(pmh,original,prefix);
      if(anesthesia)anesthesia.dataset.specialtyAnaesthesia=prefix+"pmh_previous_operations";
    }
    if(type==="psychiatry"){
      addRepeater(pmh,reference,"pmh-operations-rows",prefix,register);
      addRepeater(pmh,reference,"pmh-planned-op-rows",prefix,register);
    }
  }
  const family=section(form,type==="pediatrics"?"ped_family_diabetes":type==="psychiatry"?"psych_fam_psych":"ob_family_genetic")
    || [...form.children].find(n=>/family history/i.test(n.querySelector("h3,summary strong")?.textContent||""));
  addRepeater(family,reference,"family-history-rows",prefix,register);
  if(type==="psychiatry"){
    const med=section(form,"psych_pmh_current_meds");
    addRepeater(med,reference,"medication-rows",prefix,register);
    for(const key of ["med_otc","med_supplements","med_misuse"]){
      const row=field(reference,key)?.closest(".anam-row");
      if(row)addClone(med,row,prefix);
      const wrap=row?.nextElementSibling;
      if(wrap?.classList.contains("hidden")){
        const copy=addClone(med,wrap,prefix);
        if(copy)copy.dataset.specialtyConditional=prefix+key;
      }
    }
  }
}
function addHistory(form,type,reference,prefix){
  if(type==="psychiatry"){
    const hpi=section(form,"psych_hpi_onset")||[...form.children].find(n=>/history of present illness/i.test(n.querySelector("h3,summary strong")?.textContent||""));
    const source=section(reference,"hpi_radiation");
    if(hpi&&source){
      const panel=element(form.ownerDocument,"details","","anam-capture-subsection");
      panel.append(element(form.ownerDocument,"summary","Structured SOCRATES (if relevant)"));
      for(const child of [...source.children])if(!child.matches("h3,summary"))addClone(panel,child,prefix);
      const wrap=panel.querySelector('[id="'+prefix+'hpi-radiation-where-wrap"]');
      if(wrap)wrap.dataset.specialtyConditional=prefix+"hpi_radiation";
      hpi.append(panel);
    }
    const ros=field(reference,"ros_general_fever")?.closest(".anam-section")||[...reference.children].find(n=>/review of systems/i.test(n.querySelector("h3,summary strong")?.textContent||""));
    if(ros&&hpi)hpi.after(cleanClone(ros,prefix));
  }
  if(type!=="obstetric"){
    const epi=section(reference,"epi_travel");
    const already=[...form.children].some(n=>/epidemiological history/i.test(n.querySelector("h3,summary strong")?.textContent||""));
    const anchor=section(form,type==="psychiatry"?"psych_fam_psych":"ped_social_household");
    if(epi&&!already&&anchor)anchor.after(cleanClone(epi,prefix));
  }
}
export function installSpecialtyParity(form,type,reference,{register=()=>{},onHeaderChange=()=>{},onDobChange=()=>{},onProgress=()=>{}}={}){
  if(!form||!reference||!BMI[type]||installed.has(form)||!field(form,"ident_full_name"))return;
  const prefix=type==="pediatrics"?"ped_struct_":type==="psychiatry"?"psych_struct_":"ob_struct_";
  addBmi(form,type);addRegionalExam(form,type,reference,prefix);
  addMedicalHistory(form,type,reference,prefix,register);addHistory(form,type,reference,prefix);
  installed.add(form);
  function handle(event){
    const target=event.target;if(!target?.name)return;
    refreshSpecialtyParity(form,type);
    if(target.name==="ident_dob")onDobChange(form);
    if(["ident_full_name","ident_dob","ident_age","chief_complaint"].includes(target.name))onHeaderChange();
    if(target.closest("[data-specialty-regions]"))onProgress();
  }
  form.addEventListener("input",handle);form.addEventListener("change",handle);
  refreshSpecialtyParity(form,type);
}
export function refreshSpecialtyParity(form,type){
  if(!form)return;
  const names=BMI[type];
  if(names){
    const [weight,height,bmi]=names.map(n=>field(form,n));
    if(weight&&height&&bmi)bmi.value=calculateBmi(weight.value,height.value);
  }
  for(const block of form.querySelectorAll("[data-specialty-regions]")){
    const prefix=block.dataset.specialtyRegions;
    for(const region of REGION_NAMES){
      const wrap=block.querySelector('[id="'+prefix+'spl-'+region+'-abnormal"]');
      const status=block.querySelector('input[name="'+prefix+'spl_'+region+'_status"]:checked');
      if(wrap)wrap.classList.toggle("hidden",status?.value!=="abnormal");
    }
  }
  for(const wrap of form.querySelectorAll("[data-specialty-conditional],[data-specialty-anaesthesia]")){
    const name=wrap.dataset.specialtyConditional||wrap.dataset.specialtyAnaesthesia;
    const selected=form.querySelector('input[name="'+name+'"]:checked');
    wrap.classList.toggle("hidden",selected?.value!=="yes");
  }
}
