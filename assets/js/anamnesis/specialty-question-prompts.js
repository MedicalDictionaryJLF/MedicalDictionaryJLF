// Bilingual question support for the specialty worksheets. Existing authored CSV
// prompts take precedence. No English-only fallback is presented as Slovak.
const exact = new Map();
const topics = new Map();
const lines = (raw,cb) => raw.trim().split("\n").filter(Boolean).forEach(line=>cb(line.split("|")));
lines(`
ws_regularity|Is your menstrual cycle regular?|Máte pravidelný menštruačný cyklus?|How long is your usual cycle?||Has its regularity changed recently?||Have you missed any periods?|Koľko dní zvyčajne trvá váš cyklus?||Zmenila sa v poslednom čase jeho pravidelnosť?||Vynechala vám niekedy menštruácia?
ws_cycle_days|How many days pass from the first day of one period to the first day of the next?|Koľko dní uplynie od prvého dňa jednej menštruácie do prvého dňa nasledujúcej?|Is that interval consistent?||What was the shortest and longest recent cycle?|Je tento interval pravidelný?||Aký bol najkratší a najdlhší cyklus v poslednom čase?
ws_bleeding_days|How many days does your menstrual bleeding usually last?|Koľko dní zvyčajne trvá vaše menštruačné krvácanie?|Has the duration changed?||Is there spotting between periods?|Zmenila sa dĺžka krvácania?||Máte špinenie medzi menštruáciami?
ws_flow|How heavy is your menstrual bleeding?|Aké silné je vaše menštruačné krvácanie?|How often do you change menstrual products?||Do you pass clots or feel dizzy?|Ako často meníte menštruačné pomôcky?||Odchádzajú vám zrazeniny alebo mávate závraty?
ws_products|How often do you change pads, tampons or other menstrual products?|Ako často meníte vložky, tampóny alebo iné menštruačné pomôcky?|Do you need to change them overnight?||Do you pass large clots?|Musíte ich meniť aj v noci?||Odchádzajú vám veľké krvné zrazeniny?
ws_intermenstrual|Do you bleed between periods or after sexual intercourse?|Krvácate medzi menštruáciami alebo po pohlavnom styku?|When did it start?||How much do you bleed and is there pain?|Kedy sa to začalo?||Aké silné je krvácanie a máte bolesti?
ws_amenorrhoea|Have your periods become infrequent or stopped?|Máte menštruáciu zriedkavejšie alebo vám úplne vymizla?|When was your last period?||Could you be pregnant?||Have your weight, exercise or medications changed?|Kedy ste mali poslednú menštruáciu?||Mohli by ste byť tehotná?||Zmenila sa vaša hmotnosť, pohybová aktivita alebo liečba?
ws_postmenopausal|Have you had any vaginal bleeding since menopause?|Mali ste po menopauze vaginálne krvácanie?|When was the first episode?||Was it spotting or heavier bleeding?||Are you using hormonal therapy?|Kedy sa objavilo prvýkrát?||Išlo o špinenie alebo silnejšie krvácanie?||Užívate hormonálnu liečbu?
gyn_menarche|How old were you when you first menstruated?|Koľko ste mali rokov pri prvej menštruácii?|Were your cycles regular from the beginning?|Boli vaše cykly od začiatku pravidelné?
gyn_dysmenorrhea|Do you experience painful menstruation?|Máte bolestivú menštruáciu?|When does the pain begin in relation to bleeding?||Does it limit your daily activities?||What helps?|Kedy sa bolesť začína vo vzťahu ku krvácaniu?||Obmedzuje vás v každodenných činnostiach?||Čo vám pomáha?
ws_lmp|What was the first day of your last menstrual period?|Kedy bol prvý deň vašej poslednej menštruácie?|Was it a usual period?||Are you certain of the date?|Bola to obvyklá menštruácia?||Ste si istá dátumom?
antenatal_lmp|What was the first day of your last menstrual period?|Kedy bol prvý deň vašej poslednej menštruácie?|Were your cycles regular before pregnancy?||Was the date confirmed by early ultrasound?|Boli vaše cykly pred otehotnením pravidelné?||Potvrdil dátum skorý ultrazvuk?
ws_sexually_active|May I ask whether you are currently sexually active?|Môžem sa opýtať, či ste v súčasnosti sexuálne aktívna?|Would you prefer to discuss this privately?||Do you have any concerns about pain, infection or contraception?|Chceli by ste o tom hovoriť v súkromí?||Máte obavy týkajúce sa bolesti, infekcie alebo antikoncepcie?
ws_intercourse_pain|Do you experience pain or bleeding during or after intercourse?|Máte bolesť alebo krvácanie počas pohlavného styku alebo po ňom?|Is the pain superficial or deep?||When did it begin?|Je bolesť povrchová alebo hlboká?||Kedy sa začala?
ws_safety|Do you feel safe in your relationships and at home?|Cítite sa bezpečne vo vzťahoch a doma?|Has anyone pressured you into sexual contact or controlled your reproductive choices?||Is there anything you need to feel safe today?|Nútil vás niekto k sexuálnemu kontaktu alebo kontroloval vaše reprodukčné rozhodnutia?||Potrebujete dnes niečo, aby ste sa cítili bezpečne?
ob_gravida|How many times have you been pregnant, including this pregnancy if applicable?|Koľkokrát ste boli tehotná vrátane súčasného tehotenstva, ak je to relevantné?|What was the outcome of each pregnancy?||Were there any complications?|Ako sa skončilo každé tehotenstvo?||Vyskytli sa komplikácie?
ob_para|How many previous pregnancies reached the gestational threshold used for parity here?|Koľko predchádzajúcich tehotenstiev dosiahlo hranicu gestácie používanú pri určovaní parity?|At what gestational age did each end?||What was the outcome?|V ktorom týždni sa každé skončilo?||Aký bol výsledok?
antenatal_movements|Have you started feeling your baby's movements?|Začali ste už cítiť pohyby dieťaťa?|When did you first feel them?||What is your baby's usual pattern?|Kedy ste ich pocítili prvýkrát?||Aký je obvyklý vzorec pohybov dieťaťa?
antenatal_movements_change|Have your baby's movements decreased or changed compared with usual?|Zoslabli alebo zmenili sa pohyby dieťaťa oproti obvyklému stavu?|When did you last feel normal movements?||When did the change begin?|Kedy ste naposledy cítili obvyklé pohyby?||Kedy sa zmena začala?
antenatal_contractions|Have you been having contractions or regular tightening of your abdomen?|Máte kontrakcie alebo pravidelné tvrdnutie brucha?|When did they start?||How far apart are they and how long do they last?||Are they becoming stronger?|Kedy sa začali?||V akých intervaloch prichádzajú a ako dlho trvajú?||Sú čoraz silnejšie?
antenatal_membranes|Have you noticed fluid leaking from your vagina?|Zaznamenali ste odtok tekutiny z pošvy?|When did it start?||Was it a gush or continuous leakage?||What colour and smell was the fluid?|Kedy sa to začalo?||Išlo o náhly odtok alebo postupné unikanie?||Akú mala tekutina farbu a zápach?
antenatal_bleeding|Have you noticed vaginal bleeding during this pregnancy?|Zaznamenali ste počas tohto tehotenstva vaginálne krvácanie?|When did it begin and how heavy is it?||Is there pain, dizziness or a change in fetal movements?|Kedy sa začalo a aké je silné?||Máte bolesti, závraty alebo zmenené pohyby plodu?
antenatal_headache|Have you had a new or severe headache during pregnancy?|Mali ste počas tehotenstva novú alebo silnú bolesť hlavy?|Is it persistent?||Have you noticed visual changes or upper abdominal pain?|Je pretrvávajúca?||Zaznamenali ste poruchy videnia alebo bolesť v hornej časti brucha?
antenatal_visual|Have you noticed blurred vision, flashing lights or other visual changes?|Zaznamenali ste rozmazané videnie, záblesky alebo iné poruchy videnia?|When did they start?||Do you have headache or upper abdominal pain?|Kedy sa začali?||Máte bolesť hlavy alebo v hornej časti brucha?
antenatal_ruq|Have you had pain in the upper abdomen, especially beneath the right ribs?|Mali ste bolesť v hornej časti brucha, najmä pod pravým rebrovým oblúkom?|Is it persistent or severe?||Do you have headache, nausea or visual changes?|Je pretrvávajúca alebo silná?||Máte bolesť hlavy, nevoľnosť alebo poruchy videnia?
post_bleeding_heavy|Has your bleeding become heavier since delivery?|Zosilnelo vám krvácanie od pôrodu?|How often are you soaking pads?||Are there clots, dizziness or faintness?|Ako často sa vám premočia vložky?||Máte zrazeniny, závraty alebo pocit na odpadnutie?
post_lochia_amount|How much postpartum discharge or bleeding have you had?|Aké množstvo očistkov alebo krvácania máte po pôrode?|Is it decreasing or increasing?||Are you soaking pads or passing clots?|Zmenšuje sa alebo zväčšuje jeho množstvo?||Premáčajú sa vám vložky alebo odchádzajú zrazeniny?
post_lochia_colour|What colour are your lochia now?|Akú farbu majú teraz vaše očistky?|How has the colour changed since delivery?|Ako sa zmenila farba od pôrodu?
post_lochia_odour|Have you noticed an unpleasant smell from your lochia?|Zaznamenali ste nepríjemný zápach očistkov?|Do you also have fever, chills or lower abdominal pain?|Máte aj horúčku, zimnicu alebo bolesť v podbrušku?
post_latch|Does your baby have difficulty latching onto the breast?|Má vaše dieťa ťažkosti s prisatím na prsník?|Is feeding painful?||Does the baby seem satisfied after feeding?||How many wet nappies are there?|Je dojčenie bolestivé?||Zdá sa dieťa po dojčení spokojné?||Koľko má mokrých plienok?
post_mastitis|Have you had a painful, red or hot area of the breast, or fever?|Mali ste bolestivé, začervenané alebo teplé miesto na prsníku, prípadne horúčku?|Is one breast affected?||When did it begin?||Are you able to breastfeed or express milk?|Je postihnutý jeden prsník?||Kedy sa to začalo?||Dokážete dojčiť alebo odsávať mlieko?
post_selfharm|Since delivery, have you had thoughts of harming yourself or your baby?|Mali ste od pôrodu myšlienky na ublíženie sebe alebo dieťaťu?|Are these unwanted thoughts or do you feel you might act on them?||Do you feel able to keep yourself and your baby safe right now?|Sú to nechcené myšlienky alebo máte pocit, že by ste podľa nich mohli konať?||Dokážete teraz zabezpečiť bezpečie sebe aj dieťaťu?
post_harm_concern|Are you currently worried that you might hurt yourself or your baby?|Máte teraz obavu, že by ste mohli ublížiť sebe alebo dieťaťu?|Do you feel safe right now?||Who can support you immediately?|Cítite sa teraz bezpečne?||Kto vám môže okamžite pomôcť?
post_intrusive|Have you had unwanted or frightening intrusive thoughts since delivery?|Mali ste od pôrodu nechcené alebo desivé vtieravé myšlienky?|How distressing are they?||Do they feel unwanted or do you feel compelled to act?|Ako veľmi vás znepokojujú?||Sú nechcené alebo máte pocit, že podľa nich musíte konať?
post_psychosis|Have you felt unusually confused or noticed things others do not see or hear since delivery?|Cítili ste sa od pôrodu nezvyčajne zmätená alebo ste vnímali veci, ktoré iní nevidia ani nepočujú?|When did it start?||Have you slept recently?||Do you feel safe with your baby?|Kedy sa to začalo?||Spali ste v poslednom čase?||Cítite sa s dieťaťom bezpečne?
ws_bonding|How have you been feeling about caring for and bonding with your baby?|Ako sa cítite pri starostlivosti o dieťa a vytváraní vzťahu s ním?|Are you able to enjoy things?||Do you feel guilty or overwhelmed?||Who can help you?|Dokážete sa tešiť z vecí?||Cítite vinu alebo preťaženie?||Kto vám môže pomôcť?
`, ([k,en,sk,fe,fs])=>exact.set("ob_"+k,{en,sk,kind:"patient",followupsEn:fe.split("||"),followupsSk:fs.split("||"),positiveEn:[],positiveSk:[]}));
lines(`
psych_symptoms_mood_biological|mood, enjoyment, sleep, appetite and energy|nálada, prežívanie radosti, spánok, apetít a energia
psych_symptoms_anxiety|anxiety and panic symptoms|úzkosť a panické príznaky
psych_symptoms_activation|periods of increased energy or irritable mood|obdobia zvýšenej energie alebo podráždenej nálady
psych_symptoms_thought|organisation and content of thoughts|usporiadanie a obsah myslenia
psych_symptoms_perception_psychosis|unusual perceptions or beliefs|nezvyčajné vnemy alebo presvedčenia
psych_symptoms_cognition_behaviour|memory, attention and changes in behaviour|pamäť, pozornosť a zmeny správania
psych_past_similar_details|previous similar episodes|predchádzajúce podobné epizódy
psych_premorbid_personality|personality and functioning before illness|osobnosť a fungovanie pred ochorením
psych_interests_change|changes in interests|zmeny záujmov
psych_depersonalization_like_different|feeling detached from yourself|pocit odcudzenia od seba
psych_interpersonal_difficulties|long-standing relationship difficulties|dlhodobé ťažkosti v medziľudských vzťahoch
psych_antisocial_selfdamaging|impulsive or harmful behaviour|impulzívne alebo poškodzujúce správanie
psych_risk_selfcare|ability to eat, maintain hygiene and care for yourself|schopnosť jesť, dodržiavať hygienu a postarať sa o seba
psych_pph_prev_dx|previous psychiatric diagnoses|predchádzajúce psychiatrické diagnózy
psych_pph_hospitalizations|previous psychiatric admissions|predchádzajúce psychiatrické hospitalizácie
psych_pph_past_episodes|previous episodes of mental illness|predchádzajúce epizódy psychického ochorenia
psych_pph_selfharm|past self-harm or suicide attempts|predchádzajúce sebapoškodzovanie alebo suicidálne pokusy
psych_pph_aggression|past aggression or harm to others|predchádzajúca agresia alebo ublíženie iným
psych_pph_med_history|past psychiatric medication|predchádzajúca psychiatrická medikácia
psych_pph_adverse_reactions|adverse drug reactions|nežiaduce účinky liekov
psych_pph_adherence|adherence to treatment|dodržiavanie liečby
psych_pph_psychotherapy|previous psychotherapy|predchádzajúca psychoterapia
psych_pph_substance_impact|effect of substances on mental health|vplyv návykových látok na psychické zdravie
psych_pph_forensic|previous legal or forensic issues|predchádzajúce právne alebo forenzné problémy
psych_pmh_chronic|chronic physical illnesses|chronické somatické ochorenia
psych_pmh_neuro|neurological illnesses|neurologické ochorenia
psych_pmh_endo|endocrine and metabolic disorders|endokrinné a metabolické ochorenia
psych_pmh_infectious|relevant infections|relevantné infekcie
psych_pmh_operations|previous operations|predchádzajúce operácie
psych_pmh_current_meds|current medicines|aktuálne užívané lieky
psych_pmh_interactions|medication interactions and mental effects|liekové interakcie a účinky na psychiku
psych_pmh_allergies|allergies and reactions|alergie a reakcie
psych_pmh_concussions|head injuries and concussions|úrazy hlavy a otrasy mozgu
psych_pmh_sleep|sleep disorders|poruchy spánku
psych_sub_alcohol_types|alcohol consumption|konzumácia alkoholu
psych_sub_nicotine_forms|nicotine use|užívanie nikotínu
psych_sub_cannabis|cannabis use|užívanie kanabisu
psych_sub_stimulants|stimulant use|užívanie stimulancií
psych_sub_opioids|opioid use|užívanie opioidov
psych_sub_sedatives|sedative use|užívanie sedatív
psych_sub_hallucinogens|hallucinogen use|užívanie halucinogénov
psych_sub_dissociatives|dissociative substance use|užívanie disociatív
psych_sub_inhalants|inhalant use|užívanie inhalačných látok
psych_sub_nps|new psychoactive substances|nové psychoaktívne látky
psych_sub_summary|overall substance use|celkový vzorec užívania návykových látok
psych_fam_psych|mental illness in the family|psychické ochorenia v rodine
psych_fam_suicide|suicide or self-harm in the family|suicídium alebo sebapoškodzovanie v rodine
psych_fam_substance|substance dependence in the family|závislosti v rodine
psych_fam_personality|personality or behavioural disorders in the family|poruchy osobnosti alebo správania v rodine
psych_fam_neurodev|neurodevelopmental disorders in the family|neurovývinové poruchy v rodine
psych_fam_dynamics|family relationships and adversity|rodinné vzťahy a nepriaznivé skúsenosti
psych_social_housing|housing and living situation|bývanie a životná situácia
psych_social_work|employment or education|zamestnanie alebo vzdelávanie
psych_social_finance|financial concerns|finančné ťažkosti
psych_social_relationships|relationships and support|vzťahy a podpora
psych_social_lifestyle|daily routine and lifestyle|denný režim a životný štýl
psych_social_trauma|past traumatic experiences|predchádzajúce traumatické skúsenosti
psych_social_legal|legal concerns|právne problémy
psych_social_cultural|cultural, religious or language factors|kultúrne, náboženské alebo jazykové faktory
psych_mse_appearance|appearance, hygiene, posture and eye contact|vzhľad, hygiena, postoj a očný kontakt
psych_mse_behavior|behaviour and psychomotor activity|správanie a psychomotorická aktivita
psych_mse_speech|speech rate, volume and coherence|tempo, hlasitosť a súvislosť reči
psych_mse_mood|subjective mood|subjektívna nálada
psych_mse_affect|affect, range and congruence|afektivita, rozsah a primeranosť
psych_mse_thought_form|form and flow of thought|forma a priebeh myslenia
psych_mse_thought_content|thought content|obsah myslenia
psych_mse_perception|perceptual disturbances|poruchy vnímania
psych_mse_cognition|orientation, attention and memory|orientácia, pozornosť a pamäť
psych_mse_insight|insight into illness|náhľad na ochorenie
psych_mse_judgment|judgment and decision-making|úsudok a rozhodovanie
psych_spg_consciousness|level of consciousness|stav vedomia
psych_spg_orientation|orientation to person, place and time|orientácia osobou, miestom a časom
psych_spg_vitals|blood pressure, pulse, respiration and temperature|krvný tlak, pulz, dýchanie a teplota
psych_spg_general|general physical appearance|celkový telesný vzhľad
psych_spg_neuro|neurological findings|neurologický nález
psych_spg_intox|signs of intoxication or withdrawal|prejavy intoxikácie alebo abstinenčného stavu
psych_spg_selfharm|physical signs of self-harm|telesné známky sebapoškodenia
psych_spg_side_effects|physical adverse effects of medication|telesné nežiaduce účinky liekov
psych_spg_hydration_nutrition|hydration and nutrition|hydratácia a výživa
psych_dx_working|working diagnosis|pracovná diagnóza
psych_ddx_psych|psychiatric differential diagnosis|psychiatrická diferenciálna diagnostika
psych_ddx_organic|organic causes|organické príčiny
psych_ddx_substance|substance-induced disorders|poruchy vyvolané návykovými látkami
psych_ddx_neuro|neurological causes|neurologické príčiny
psych_ddx_endo|endocrine or metabolic causes|endokrinné alebo metabolické príčiny
psych_ddx_infectious|infectious causes|infekčné príčiny
psych_ddx_autoimmune|autoimmune or inflammatory causes|autoimunitné alebo zápalové príčiny
psych_ddx_medication|medication-induced causes|liekmi vyvolané príčiny
psych_ddx_delirium_vs_psychosis|distinguishing delirium from primary psychosis|odlíšenie delíria od primárnej psychózy
psych_vital_bp|blood pressure|krvný tlak
psych_vital_hr|heart rate|srdcová frekvencia
psych_vital_rr|respiratory rate|dychová frekvencia
psych_vital_temp|temperature|telesná teplota
psych_vital_spo2|oxygen saturation|saturácia kyslíkom
psych_vital_weight|body weight|telesná hmotnosť
psych_vital_height|height|telesná výška
ped_vital_bmi|calculated BMI|vypočítaný BMI
ped_vital_weight_percentile|weight percentile|percentil hmotnosti
ped_vital_height_percentile|height percentile|percentil výšky
ped_vital_head_circumference|head circumference|obvod hlavy
ped_spl_capillary_refill|capillary refill time|čas kapilárneho návratu
ped_dev_head_control|head control|udržanie hlavičky
ped_dev_rolling|rolling over|pretáčanie
ped_dev_sitting|sitting without support|samostatný sed
ped_dev_standing|standing|státie
ped_dev_walking|independent walking|samostatná chôdza
ped_dev_first_words|first words|prvé slová
ped_dev_sentences|first sentences|prvé vety
ped_dev_learning|learning difficulties|ťažkosti s učením
ped_dev_attention|attention difficulties|ťažkosti s pozornosťou
ped_dev_hyperactivity|hyperactivity|hyperaktivita
ped_dev_behavioral|behavioural difficulties|poruchy správania
ped_birth_place|place of birth|miesto pôrodu
ped_gestational_week|gestational age at birth|gestačný vek pri narodení
ped_labor_duration|duration of labour|trvanie pôrodu
ped_birth_weight|birth weight|pôrodná hmotnosť
ped_apgar_1|Apgar score at one minute|Apgar skóre v prvej minúte
ped_apgar_5|Apgar score at five minutes|Apgar skóre v piatej minúte
ped_apgar_10|Apgar score at ten minutes|Apgar skóre v desiatej minúte
ped_nicu|neonatal intensive care|neonatologická intenzívna starostlivosť
ped_labor_induced|labour induction|indukcia pôrodu
ped_hospital_stay_longer|prolonged hospital stay after birth|predĺžená hospitalizácia po pôrode
ped_hpi_severity|symptom severity|intenzita príznaku
`,([k,en,sk])=>topics.set(k,{en,sk}));
const pairs = (en,sk) => [en.split("||"),sk.split("||")];
const branches = {
  symptom:pairs("When did it begin?||How often does it occur and how severe is it?||What makes it better or worse?","Kedy sa to začalo?||Ako často sa to vyskytuje a aké je to závažné?||Čo to zlepšuje alebo zhoršuje?"),
  pediatric:pairs("When did you first notice this?||How does it differ from the child's usual state?||Has it affected feeding, sleep, play or school?","Kedy ste si to prvýkrát všimli?||Ako sa to líši od bežného stavu dieťaťa?||Ovplyvnilo to kŕmenie, spánok, hru alebo školu?"),
  milestone:pairs("At what age was this milestone reached?||Was there any loss of previously acquired skills?||Were developmental concerns evaluated?","V akom veku dieťa dosiahlo tento míľnik?||Došlo k strate už získaných schopností?||Boli vývinové ťažkosti vyšetrené?"),
  birth:pairs("At what gestational age did this occur?||Were there complications for the mother or baby?||Is there a discharge summary or birth record?","V ktorom gestačnom týždni sa to udialo?||Vyskytli sa komplikácie u matky alebo dieťaťa?||Je dostupná prepúšťacia správa alebo záznam o pôrode?"),
  menstrual:pairs("When did you first notice a change?||How does this relate to your cycle?||Is there pain, abnormal bleeding or another symptom?","Kedy ste prvýkrát zaznamenali zmenu?||Ako to súvisí s vaším cyklom?||Máte bolesť, abnormálne krvácanie alebo iný príznak?"),
  sexual:pairs("Would you prefer to discuss this privately?||When was the last relevant event or change?||Are there concerns about pain, infection, pregnancy or safety?","Chceli by ste o tom hovoriť v súkromí?||Kedy sa udalosť alebo zmena naposledy vyskytla?||Máte obavy týkajúce sa bolesti, infekcie, gravidity alebo bezpečia?"),
  pregnancy:pairs("When during pregnancy did this occur?||Were any tests or treatments needed?||What was the outcome or follow-up?","Kedy počas tehotenstva sa to vyskytlo?||Boli potrebné vyšetrenia alebo liečba?||Aký bol výsledok alebo ďalšie sledovanie?"),
  recovery:pairs("When after delivery did this begin?||Is it improving or worsening?||Have you needed assessment or treatment?","Kedy po pôrode sa to začalo?||Zlepšuje sa to alebo zhoršuje?||Potrebovali ste vyšetrenie alebo liečbu?"),
  feeding:pairs("When did the difficulty begin?||How often is the baby feeding and is there adequate urine output?||What support or assessment have you received?","Kedy sa ťažkosti začali?||Ako často dieťa prijíma potravu a má dostatok mokrých plienok?||Akú podporu alebo vyšetrenie ste dostali?"),
  mental:pairs("When did you first notice this?||How does it affect your daily life?||Has it changed with stress, sleep, medication or substance use?","Kedy ste si to prvýkrát všimli?||Ako to ovplyvňuje váš každodenný život?||Zmenilo sa to pri strese, zmene spánku, liečby alebo užívaní látok?"),
  family:pairs("Which relative was affected?||At what age was the condition first diagnosed?||Were there complications or similar cases in the family?","Ktorý príbuzný bol postihnutý?||V akom veku bolo ochorenie prvýkrát diagnostikované?||Vyskytli sa komplikácie alebo podobné prípady v rodine?"),
  medical:pairs("When was it diagnosed or first noticed?||What treatment or monitoring have you received?||Were there complications or admissions?","Kedy bolo ochorenie diagnostikované alebo prvýkrát zistené?||Akú liečbu alebo sledovanie ste absolvovali?||Vyskytli sa komplikácie alebo hospitalizácie?"),
  medication:pairs("Which medicine, dose and schedule?||When did you start, stop or last take it?||Did it help or cause adverse effects?","Ktorý liek, v akej dávke a ako často?||Kedy ste ho začali užívať, vysadili alebo užili naposledy?||Pomohol vám alebo spôsobil nežiaduce účinky?"),
  substance:pairs("What amount and how often?||When did you last use it?||Have you noticed withdrawal symptoms, dependence or consequences?","Aké množstvo a ako často?||Kedy ste látku užili naposledy?||Zaznamenali ste abstinenčné príznaky, závislosť alebo následky?"),
  social:pairs("Could you describe your current situation?||Has anything changed recently?||What support do you have?","Môžete opísať svoju súčasnú situáciu?||Zmenilo sa niečo v poslednom čase?||Akú podporu máte?"),
  clinical:pairs("Document only what was actually observed, measured or verified.||Specify method, timing, relevant positive and negative findings; record if not assessed.","Zaznamenajte iba skutočne pozorované, namerané alebo overené údaje.||Uveďte metódu, čas a relevantné pozitívne aj negatívne nálezy; zaznamenajte, ak sa nehodnotilo."),
  investigation:pairs("Verify the date, method, result and units in the record.||Note abnormal findings, clinical context and planned follow-up.","Overte dátum, metódu, výsledok a jednotky v dokumentácii.||Uveďte abnormálne nálezy, klinický kontext a plánované kontroly."),
  examination:pairs("Confirm consent, indication and whether the examination was performed.||Describe the observed findings, site, severity and asymmetry where applicable.","Overte súhlas, indikáciu a či bolo vyšetrenie vykonané.||Opíšte zistené nálezy, miesto, závažnosť a prípadnú asymetriu."),
  risk:pairs("Ask sensitively and privately if appropriate.||Clarify current safety, recent changes and available support; escalate urgent concerns to the supervisor.","Pýtajte sa citlivo a podľa potreby v súkromí.||Objasnite aktuálne bezpečie, nedávne zmeny a dostupnú podporu; urgentné obavy oznámte školiteľovi.")
};
function branchFor(key,clinical){
  if(clinical){
    if(/test|scan|ultrasound|screen|investig|result|ctg|ogtt|blood_group|antibod|gbs|fundal|fetal_rate|vital|bmi/.test(key))return "investigation";
    if(/spl_|spg_|exam|speculum|bimanual|pelvic_floor|tenderness|uterus/.test(key))return "examination";
    return "clinical";
  }
  if(/family_|fam_/.test(key))return "family";
  if(/selfharm|harm_concern|safety|risk_|trauma|abuse/.test(key))return "risk";
  if(/med_|medication|allerg|treatment|supplement/.test(key))return "medication";
  if(/sub_|substance|smoking|alcohol|caffeine|nicotine|drugs/.test(key))return "substance";
  if(/sexual|contracep|partners|intercourse|sti_|gyn_sti/.test(key))return "sexual";
  if(/gyn_|cycle|menstr|menopause|ws_lmp|ws_flow|ws_bleeding_days|ws_products|ws_regularity|ws_amenorrhoea/.test(key))return "menstrual";
  if(/post_(feeding|latch|milk|nipple|breast|mastitis)|ws_expression|ped_feed/.test(key))return "feeding";
  if(/post_(mood|depression|sleep|blues|intrusive|psych)|psych_symptoms/.test(key))return "mental";
  if(/post_|ws_post_|ws_bonding/.test(key))return "recovery";
  if(/antenatal_|ob_ob_|ob_preg_|ws_chorionicity|ws_booking|ws_access|ped_prenatal|ped_birth|ped_apgar|ped_neonatal|ped_gestational|ped_labor|ped_delivery|ped_nicu|ped_resuscitation/.test(key))return "birth";
  if(/ped_dev_/.test(key))return "milestone";
  if(/ped_ros_|ped_assoc_|ped_hpi_|ped_impact|ped_prog_/.test(key))return "pediatric";
  if(/pmh_|pph_|hospital|operation|infection|diagnos/.test(key))return "medical";
  if(/social_|epi_|headsss_/.test(key))return "social";
  if(/^psych_/.test(key))return "mental";
  return "symptom";
}
export function normalizeSpecialtyQuestionKey(name){
  return String(name||"").replace(/^(?:ped|psych|ob)_struct_/,"").replace(/^ob_(preg|fetus|baby|visit|test|med|allergy|procedure)_\d+_/,"ob_$1_").replace(/_\d+$/,"");
}
export function specialtyPrompt(name,labels,clinical=false){
  const key=normalizeSpecialtyQuestionKey(name);
  if(exact.has(key))return exact.get(key);
  const topic=topics.get(key)||labels;
  if(!topic?.en||!topic?.sk||topic.en.trim()===topic.sk.trim())return null;
  const branch=branchFor(key,clinical),[followupsEn,followupsSk]=branches[branch];
  let en,sk;
  if(clinical){en="Assess and document: "+topic.en+".";sk="Zhodnoťte a zaznamenajte: "+topic.sk+".";}
  else if(branch==="milestone"){en="At what age did the child reach this milestone: "+topic.en+"?";sk="V akom veku dieťa dosiahlo tento míľnik: "+topic.sk+"?";}
  else if(branch==="pediatric"){en="Have you noticed any of the following in your child: "+topic.en+"?";sk="Zaznamenali ste u dieťaťa nasledujúce ťažkosti: "+topic.sk+"?";}
  else if(branch==="risk"){en="If you feel comfortable, could you tell me about this: "+topic.en+"?";sk="Ak vám to vyhovuje, môžete mi povedať viac o tejto téme: "+topic.sk+"?";}
  else {en="Could you tell me about this: "+topic.en+"?";sk="Môžete mi povedať viac o tejto téme: "+topic.sk+"?";}
  return {en,sk,kind:clinical?"clinical":"patient",followupsEn,followupsSk,positiveEn:[],positiveSk:[]};
}
export function specialtyTopic(name){return topics.get(normalizeSpecialtyQuestionKey(name))||null;}
