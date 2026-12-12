// NABTA web app: hash-routed views over the local IndexedDB. No server.
import type { Calibration, DeviceSeen, Plant, Reading } from "../types";
import {
  deleteDemoReadings, deletePlant, getCalibration, getPlant, getReadings, getSetting, getSyncState,
  linkDevice, listPlants, listSettings, deleteSetting, putPlant, putSetting, saveCalibration, saveReadings, RecordConflictError
} from "../db";
import { downloadReadingsCsv } from "../csv";
import { NabtaBleTransport, TransferError } from "../bleTransport";
import { DeviceResetError, syncDevice } from "../sync";
import { importDeviceCsv } from "../deviceCsv";
import { calculateMoisture } from "../calibration";
import type { DeviceInfo, DeviceRecord } from "../protocol";
import { INFO_FLAG } from "../protocol";
import {
  RANGES, batteryLabel, chartable, detectWaterings, escapeHtml as esc, fmtAge, fmtDateTime, fmtNumber,
  moistureOf, plantStatus, seriesOf, stats, type Metric, type RangeKey
} from "./model";
import { lineChart } from "./chart";
import {
  account, authErrorText, continueAsGuest, onAccount, requestSync, resetPassword, signIn, signOutAndClear,
  signUp, startAccount, syncNowFromUi
} from "../cloud/account";

export const APP_VERSION = "0.6.0";

// ------------------------------------------------------------------ state
const ui = {
  range: "7d" as RangeKey,
  metric: "moisture" as Metric,
  busy: false,
  confirmDelete: "",
  ble: null as null | { t: NabtaBleTransport; info: DeviceInfo; live: { newest: DeviceRecord | null; deviceTimeSec: number } },
  progress: "",
  calDraft: {} as Record<string, { dry?: number; wet?: number }>,
  confirmSignOut: false
};

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const view = () => $("#view")!;

function notify(text: string, kind: "ok" | "error" = "ok") {
  const box = $("#toast")!;
  box.textContent = text;
  box.className = `toast ${kind}`;
  box.hidden = false;
  window.clearTimeout(Number(box.dataset.timer));
  box.dataset.timer = String(window.setTimeout(() => { box.hidden = true; }, kind === "error" ? 9000 : 5000));
}

function errorText(e: unknown): string {
  if (e instanceof DeviceResetError) return "رُفضت المزامنة: عدّادات الجهاز رجعت للخلف (أُعيدت برمجته؟). المتابعة كانت ستكتب فوق قراءات محفوظة.";
  if (e instanceof RecordConflictError) return "رُفضت المزامنة: وصلت قراءة مختلفة بنفس رقم قراءة محفوظة. ربما أُعيد ضبط الجهاز. لم يُحفظ شيء.";
  if (e instanceof TransferError) return "انقطع النقل أو وصل ناقصًا بعد 3 محاولات. قرّب الجوال من الجهاز واضغط زره ثم أعد المحاولة.";
  const m = e instanceof Error ? e.message : String(e);
  if (/User cancelled|NotFoundError/i.test(m)) return "لم يُختر جهاز.";
  if (/Web Bluetooth is unavailable/.test(m)) return "هذا المتصفح لا يدعم البلوتوث. على أندرويد استخدم Chrome، وعلى آيفون استورد ملف CSV.";
  return `تعذّر التنفيذ: ${m}`;
}

// ------------------------------------------------------------------ data
interface PlantBundle { plant: Plant; deviceId: string | undefined; rows: Reading[]; cal: Calibration | undefined }

async function loadPlant(plant: Plant): Promise<PlantBundle> {
  const deviceId = await getSetting<string>(`device:${plant.id}`);
  const [rows, cal] = await Promise.all([deviceId ? getReadings(deviceId) : Promise.resolve([]), getCalibration(plant.id)]);
  return { plant, deviceId, rows, cal };
}

async function plantOptions(selected?: string): Promise<string> {
  const plants = await listPlants();
  return plants.map(p => `<option value="${esc(p.id)}" ${p.id === selected ? "selected" : ""}>${esc(p.name)}</option>`).join("");
}

// ------------------------------------------------------------------ pieces
function soilGauge(moisture: number | null, threshold: number | undefined, label: string): string {
  const level = moisture === null ? 0 : Math.max(0, Math.min(100, moisture));
  return `<figure class="gauge" aria-label="رطوبة التربة ${moisture === null ? "غير معروفة" : fmtNumber(level) + "%"}">
    <div class="gauge-col" aria-hidden="true">
      <div class="gauge-water" style="height:${level}%"></div>
      ${threshold !== undefined ? `<div class="gauge-threshold" style="bottom:${threshold}%"><span>حد الري ${fmtNumber(threshold)}%</span></div>` : ""}
    </div>
    <figcaption>
      <strong class="gauge-value">${moisture === null ? "—" : fmtNumber(level)}<small>${moisture === null ? "" : "%"}</small></strong>
      <span class="gauge-label">${esc(label)}</span>
    </figcaption>
  </figure>`;
}

function stateClass(state: string) { return `state state-${state}`; }

function readingsTable(rows: Reading[], cal: Calibration | undefined, limit = 20): string {
  const shown = rows.slice().reverse().slice(0, limit);
  if (!shown.length) return `<p class="empty">لا توجد قراءات بعد.</p>`;
  return `<div class="table-wrap"><table>
    <thead><tr><th scope="col">الوقت</th><th scope="col">الرطوبة</th><th scope="col">جهد الحساس</th><th scope="col">البطارية</th><th scope="col">المصدر</th></tr></thead>
    <tbody>${shown.map(r => {
      const m = moistureOf(r, cal);
      return `<tr class="${r.quality === "invalid" ? "row-invalid" : ""}">
        <td>${r.timestampMs ? fmtDateTime(r.timestampMs) : "قبل ضبط الساعة"}</td>
        <td>${m === null ? (r.quality === "invalid" ? "غير صالحة" : "—") : fmtNumber(m) + "%"}</td>
        <td>${fmtNumber(r.sensorMv)} mV</td>
        <td>${r.batteryMv === null ? "—" : fmtNumber(r.batteryMv / 1000, 2) + " ف"}</td>
        <td>${r.source === "demo" ? "تجريبي" : r.source === "ble" ? "بلوتوث" : "ملف CSV"}</td></tr>`;
    }).join("")}</tbody></table></div>
    ${rows.length > limit ? `<p class="hint">يعرض آخر ${limit} قراءة من ${fmtNumber(rows.length)}. التصدير يشمل الكل.</p>` : ""}`;
}

// ------------------------------------------------------------------ views
async function homeView(): Promise<string> {
  const plants = await listPlants();
  if (!plants.length) {
    return `<section class="onboard">
      <h1>ابدأ بنبتتك الأولى</h1>
      <p>نبتة يتابع رطوبة التربة عند جذور نبتتك ويحفظ القراءات على هذا الجهاز فقط.</p>
      <form id="plant-form" class="form">
        <label>اسم النبتة<input name="name" required maxlength="50" placeholder="شجرة الليمون"></label>
        <label>النوع<input name="species" maxlength="60" placeholder="ليمون"></label>
        <label>المكان<input name="location" maxlength="60" placeholder="الحوش"></label>
        <button class="btn primary">أضف النبتة</button>
      </form>
    </section>`;
  }
  const bundles = await Promise.all(plants.map(loadPlant));
  const statuses = bundles.map(b => plantStatus(b.plant, b.deviceId, b.rows, b.cal));
  const thirsty = statuses.filter(s => s.state === "needs-water").length;
  return `<section class="page-head">
      <h1>نباتاتك</h1>
      <p>${thirsty ? `${thirsty === 1 ? "نبتة واحدة تحتاج" : `${thirsty} نباتات تحتاج`} ري الآن.` : "لا توجد نبتة تحت حد الري."}</p>
    </section>
    <ul class="plant-list">${bundles.map((b, i) => {
      const s = statuses[i]!;
      const t = s.latest ? (s.latest.timestampMs ?? s.latest.receivedAt) : null;
      return `<li><a class="plant-row" href="#/plant/${esc(b.plant.id)}">
        <span class="plant-moisture ${s.moisture === null ? "none" : ""}">${s.moisture === null ? "—" : fmtNumber(s.moisture) + "%"}</span>
        <span class="plant-main"><strong>${esc(b.plant.name)}</strong><span>${esc([b.plant.species, b.plant.location].filter(Boolean).join("، ") || "بدون تفاصيل")}</span></span>
        <span class="${stateClass(s.state)}">${esc(s.label)}</span>
        <span class="plant-age">${t ? fmtAge(t) : ""}</span>
      </a></li>`;
    }).join("")}</ul>
    <p class="actions"><a class="btn" href="#/plants">إدارة النباتات</a><a class="btn" href="#/device">مزامنة الجهاز</a></p>`;
}

async function plantsView(): Promise<string> {
  const plants = await listPlants();
  return `<section class="page-head"><h1>النباتات</h1><p>لكل نبتة ملف مستقل: جهازها ومعايرتها وحد الري الخاص بها.</p></section>
    <form id="plant-form" class="form panel">
      <h2>نبتة جديدة</h2>
      <label>الاسم<input name="name" required maxlength="50" placeholder="شجرة الليمون"></label>
      <label>النوع<input name="species" maxlength="60"></label>
      <label>المكان<input name="location" maxlength="60"></label>
      <button class="btn primary">أضف النبتة</button>
    </form>
    ${plants.length ? `<ul class="simple-list">${plants.map(p => `<li><a href="#/plant/${esc(p.id)}">${esc(p.name)}</a><span>${esc(p.species ?? "")}</span><a class="link" href="#/plant/${esc(p.id)}/edit">تعديل</a></li>`).join("")}</ul>` : `<p class="empty">لم تُضف أي نبتة بعد.</p>`}`;
}

async function plantView(id: string): Promise<string> {
  const plant = await getPlant(id);
  if (!plant) return `<p class="empty">هذه النبتة غير موجودة. <a href="#/plants">النباتات</a></p>`;
  const b = await loadPlant(plant);
  const s = plantStatus(plant, b.deviceId, b.rows, b.cal);
  const isDemo = !!b.deviceId?.startsWith("DEMO-");
  const rows = chartable(b.rows, isDemo);
  const pts = seriesOf(rows, ui.metric, b.cal, ui.range);
  const moistPts = ui.metric === "moisture" ? pts : seriesOf(rows, "moisture", b.cal, ui.range);
  const waterings = detectWaterings(moistPts);
  const st = stats(pts);
  const unit = ui.metric === "moisture" ? "%" : "mV";
  const latest = s.latest;
  const bat = batteryLabel(latest?.batteryMv ?? null);
  const t = latest ? (latest.timestampMs ?? latest.receivedAt) : null;
  return `<section class="plant-head">
      <div><h1>${esc(plant.name)}</h1><p>${esc([plant.species, plant.location].filter(Boolean).join("، ") || "")}</p></div>
      <nav class="sub-actions" aria-label="إجراءات النبتة">
        <a class="btn" href="#/plant/${esc(id)}/calibrate">المعايرة</a>
        <a class="btn" href="#/plant/${esc(id)}/edit">تعديل</a>
      </nav>
    </section>
    ${isDemo ? `<p class="banner">هذه بيانات تجريبية للمعاينة فقط، وليست قياسًا حقيقيًا. احذفها من الإعدادات.</p>` : ""}
    <section class="overview">
      ${soilGauge(s.moisture, plant.thresholdPercent, s.label)}
      <dl class="facts">
        <div><dt>الحالة</dt><dd><span class="${stateClass(s.state)}">${esc(s.label)}</span><small>${esc(s.detail)}</small></dd></div>
        <div><dt>آخر قراءة</dt><dd>${t ? fmtAge(t) : "—"}<small>${latest?.timestampMs ? fmtDateTime(latest.timestampMs) : latest ? "قبل ضبط ساعة الجهاز" : ""}</small></dd></div>
        <div><dt>البطارية</dt><dd class="${bat.low ? "warn" : ""}">${esc(bat.text)}<small>${bat.low ? "اشحن الجهاز قريبًا" : ""}</small></dd></div>
        <div><dt>جهد الحساس</dt><dd>${latest ? fmtNumber(latest.sensorMv) + " mV" : "—"}<small>عند مدخل اللوحة</small></dd></div>
        <div><dt>الجهاز</dt><dd>${b.deviceId ? esc(b.deviceId) : `<a href="#/device">اربط جهازًا</a>`}</dd></div>
      </dl>
    </section>
    <section class="panel">
      <div class="chart-head">
        <h2>السجل</h2>
        <div class="seg" role="group" aria-label="القياس">
          ${(["moisture", "sensor", "battery"] as Metric[]).map(m => `<button data-metric="${m}" aria-pressed="${ui.metric === m}">${m === "moisture" ? "الرطوبة" : m === "sensor" ? "جهد الحساس" : "البطارية"}</button>`).join("")}
        </div>
        <div class="seg" role="group" aria-label="الفترة">
          ${(Object.keys(RANGES) as RangeKey[]).map(r => `<button data-range="${r}" aria-pressed="${ui.range === r}">${RANGES[r].label}</button>`).join("")}
        </div>
      </div>
      ${ui.metric === "moisture" && !b.cal ? `<p class="chart-empty">الرطوبة تظهر بعد <a href="#/plant/${esc(id)}/calibrate">المعايرة</a>. اختر «جهد الحساس» لرؤية القراءات الخام.</p>` :
        lineChart(pts, {
          title: `${ui.metric === "moisture" ? "رطوبة التربة" : ui.metric === "sensor" ? "جهد الحساس" : "جهد البطارية"} خلال ${RANGES[ui.range].label}`,
          unit, ...(ui.metric === "moisture" ? { yRange: [0, 100] as [number, number] } : {}),
          ...(ui.metric === "moisture" && plant.thresholdPercent !== undefined ? { guide: { value: plant.thresholdPercent, label: "حد الري" } } : {}),
          marks: waterings,
          color: ui.metric === "battery" ? "var(--leaf)" : ui.metric === "sensor" ? "var(--soil)" : "var(--water)"
        })}
      ${st ? `<p class="chart-stats">أدنى ${fmtNumber(st.min)} · المتوسط ${fmtNumber(st.avg)} · أعلى ${fmtNumber(st.max)} ${unit} · ${fmtNumber(st.count)} قراءة${waterings.length && ui.metric === "moisture" ? ` · ${waterings.length} ريّة محتملة (خطوط متقطعة)` : ""}</p>` : ""}
    </section>
    <section class="panel">
      <div class="chart-head"><h2>القراءات</h2><button class="btn" data-action="export" data-device="${esc(b.deviceId ?? "")}" ${b.rows.length ? "" : "disabled"}>تصدير CSV</button></div>
      ${readingsTable(b.rows, b.cal)}
    </section>`;
}

async function editView(id: string): Promise<string> {
  const p = await getPlant(id);
  if (!p) return `<p class="empty">هذه النبتة غير موجودة.</p>`;
  return `<section class="page-head"><h1>تعديل ${esc(p.name)}</h1></section>
    <form id="edit-form" class="form panel" data-id="${esc(id)}">
      <label>الاسم<input name="name" required maxlength="50" value="${esc(p.name)}"></label>
      <label>النوع<input name="species" maxlength="60" value="${esc(p.species ?? "")}"></label>
      <label>المكان<input name="location" maxlength="60" value="${esc(p.location ?? "")}"></label>
      <label>حد الري (%)<input name="threshold" type="number" min="1" max="99" step="1" value="${p.thresholdPercent ?? ""}" placeholder="اتركه فارغًا حتى تتابع أسبوعين"></label>
      <label class="wide">ملاحظات<textarea name="notes" rows="3" maxlength="500">${esc(p.notes ?? "")}</textarea></label>
      <p class="hint wide">حد الري: سجّل لمدة أسبوعين الرطوبة التي كنت تسقي عندها عادة، واجعلها الحد.</p>
      <div class="actions wide"><button class="btn primary">احفظ التعديلات</button><a class="btn" href="#/plant/${esc(id)}">رجوع</a></div>
    </form>
    <section class="panel danger">
      <h2>حذف النبتة</h2>
      <p>يحذف ملف النبتة ومعايرتها وربطها بالجهاز. قراءات الجهاز تبقى محفوظة.</p>
      <button class="btn danger" data-action="delete-plant" data-id="${esc(id)}">${ui.confirmDelete === id ? "اضغط مرة ثانية لتأكيد الحذف" : "احذف النبتة"}</button>
    </section>`;
}

async function calibrateView(id: string): Promise<string> {
  const p = await getPlant(id);
  if (!p) return `<p class="empty">هذه النبتة غير موجودة.</p>`;
  const b = await loadPlant(p);
  const draft = ui.calDraft[id] ?? (ui.calDraft[id] = { ...(b.cal ? { dry: b.cal.vDryMv, wet: b.cal.vWetMv } : {}) });
  const recent = b.rows.filter(r => r.quality !== "invalid").slice(-12).reverse();
  const latest = recent[0];
  const preview = draft.dry !== undefined && draft.wet !== undefined && latest
    ? calculateMoisture(latest.sensorMv, draft.dry, draft.wet) : null;
  const live = ui.ble?.live.newest && ui.ble.info.deviceId === b.deviceId ? ui.ble.live.newest : null;
  const pick = (which: "dry" | "wet") => `<details class="pick"><summary>اختر من القراءات</summary>
      ${recent.length ? `<ul>${recent.map(r => `<li><button type="button" data-cal="${which}" data-mv="${r.sensorMv}">${fmtNumber(r.sensorMv)} mV <small>${r.timestampMs ? fmtDateTime(r.timestampMs) : "قبل ضبط الساعة"}</small></button></li>`).join("")}</ul>` : `<p class="hint">لا توجد قراءات بعد. زامن الجهاز أولًا.</p>`}
      ${live ? `<button type="button" class="btn" data-cal="${which}" data-mv="${live.sensorMv}">آخر قراءة من الجهاز المتصل: ${fmtNumber(live.sensorMv)} mV</button>` : ""}
    </details>`;
  return `<section class="page-head"><h1>معايرة ${esc(p.name)}</h1>
      <p>المعايرة تحوّل جهد الحساس إلى نسبة رطوبة لتربة هذه النبتة. القيم بالمللي فولت عند مدخل اللوحة.</p></section>
    <form id="cal-form" class="panel steps" data-id="${esc(id)}">
      <ol>
        <li><h2>قراءة التربة الجافة</h2>
          <p>خذ عينة من تربة مكان الشجرة، جففها في وعاء، واغرز الحساس فيها حتى الخط. لا تجفف الشجرة نفسها.</p>
          <label>V_dry (mV)<input name="dry" type="number" min="0" max="2199" step="1" value="${draft.dry ?? ""}" required></label>
          ${pick("dry")}
        </li>
        <li><h2>قراءة التربة بعد الري</h2>
          <p>في مكان الشجرة نفسه، بعد ريّة عادية عميقة بـ 24 ساعة.</p>
          <label>V_wet (mV)<input name="wet" type="number" min="0" max="2199" step="1" value="${draft.wet ?? ""}" required></label>
          ${pick("wet")}
        </li>
        <li><h2>راجع واحفظ</h2>
          <p>يجب أن تكون الجافة أعلى من الرطبة بـ 300 mV على الأقل.${draft.dry !== undefined && draft.wet !== undefined ? ` الفرق الحالي ${fmtNumber(draft.dry - draft.wet)} mV.` : ""}</p>
          ${preview ? `<p class="preview">آخر قراءة (${fmtNumber(latest!.sensorMv)} mV) تعني ${preview.status === "valid" ? `رطوبة ${fmtNumber(preview.moisturePercent)}%` : "قيمة غير صالحة مع هذه المعايرة"}.</p>` : ""}
          <div class="actions"><button class="btn primary">احفظ المعايرة</button><a class="btn" href="#/plant/${esc(id)}">رجوع</a></div>
          ${b.cal ? `<p class="hint">المعايرة الحالية: جافة ${fmtNumber(b.cal.vDryMv)}، رطبة ${fmtNumber(b.cal.vWetMv)} mV، محفوظة ${fmtDateTime(b.cal.calibratedAt)}.</p>` : `<p class="hint">هذه النبتة غير معايرة بعد.</p>`}
        </li>
      </ol>
    </form>`;
}

async function deviceView(): Promise<string> {
  const ble = NabtaBleTransport.isAvailable();
  const links = await listSettings("device:");
  const plants = await listPlants();
  const linked = await Promise.all(links.map(async l => {
    const deviceId = String(l.value);
    const plant = plants.find(p => `device:${p.id}` === l.key);
    const st = await getSyncState(deviceId);
    const seen = await getSetting<DeviceSeen>(`seen:${deviceId}`);
    return { deviceId, plant, st, seen };
  }));
  const c = ui.ble;
  const defaultPlant = c ? links.find(l => l.value === c.info.deviceId)?.key.slice(7) ?? plants[0]?.id : plants[0]?.id;
  const opts = await plantOptions(defaultPlant);
  return `<section class="page-head"><h1>الجهاز</h1><p>المزامنة تنقل القراءات المخزنة في جهاز نبتة إلى هذا الجوال.</p></section>
    ${plants.length ? "" : `<p class="banner">أضف نبتة أولًا من <a href="#/plants">النباتات</a> ليُربط بها الجهاز.</p>`}
    <section class="panel">
      <h2>بالبلوتوث</h2>
      ${!c ? `<ol class="howto"><li>اضغط زر الجهاز ضغطة قصيرة. يبقى متاحًا 60 ثانية.</li><li>اضغط «اتصل بالجهاز» واختر NABTA من القائمة.</li></ol>
        <button class="btn primary" data-action="connect" ${ble && !ui.busy ? "" : "disabled"}>اتصل بالجهاز</button>
        ${ble ? "" : `<p class="warn-text">هذا المتصفح لا يدعم البلوتوث. على أندرويد استخدم Chrome. على آيفون: Bluefy غير معتمد قبل نجاح اختباراته، فاستخدم ملف CSV.</p>`}` : `
        <dl class="device-card">
          <div><dt>الجهاز</dt><dd>${esc(c.info.deviceId)}</dd></div>
          <div><dt>البرنامج</dt><dd>${esc(c.info.firmwareVersion)} · بروتوكول ${c.info.protocolMajor}.${c.info.protocolMinor}</dd></div>
          <div><dt>ساعة الجهاز</dt><dd>${c.info.flags & INFO_FLAG.clockSet ? "مضبوطة" : "غير مضبوطة (تُضبط مع المزامنة)"}</dd></div>
          <div><dt>البطارية</dt><dd>${c.info.flags & INFO_FLAG.batteryLow ? `<span class="warn">منخفضة</span>` : "جيدة"}</dd></div>
          <div><dt>التخزين</dt><dd>${c.info.flags & INFO_FLAG.storageError ? `<span class="warn">فيه خطأ</span>` : "سليم"}</dd></div>
          <div><dt>آخر قياس</dt><dd>${c.live.newest ? `${fmtNumber(c.live.newest.sensorMv)} mV${c.live.newest.timeSec ? `، ${fmtDateTime(c.live.newest.timeSec * 1000)}` : ""}` : "لا توجد قراءات"}</dd></div>
        </dl>
        <form id="sync-form" class="form inline">
          <label>اربطه بالنبتة<select name="plant" required>${opts}</select></label>
          <button class="btn primary" ${ui.busy || !plants.length ? "disabled" : ""}>زامن الآن</button>
          <button type="button" class="btn" data-action="disconnect" ${ui.busy ? "disabled" : ""}>اقطع الاتصال</button>
        </form>
        ${ui.progress ? `<p class="progress" role="status">${esc(ui.progress)}</p>` : ""}`}
    </section>
    <section class="panel">
      <h2>بملف من شبكة الجهاز (بديل لأي جوال)</h2>
      <ol class="howto"><li>اضغط زر الجهاز 5 ثوانٍ.</li><li>اتصل بشبكة Wi-Fi باسم NABTA-XXXX وافتح 192.168.4.1.</li><li>نزّل ملف nabta.csv، ارجع للإنترنت، واستورده هنا.</li></ol>
      <form id="csv-form" class="form inline">
        <label>للنبتة<select name="plant" required>${opts}</select></label>
        <label class="file">ملف nabta.csv<input name="file" type="file" accept=".csv,text/csv" required></label>
        <button class="btn primary" ${ui.busy || !plants.length ? "disabled" : ""}>استورد</button>
      </form>
    </section>
    <section class="panel">
      <h2>الأجهزة المربوطة</h2>
      ${linked.length ? `<ul class="simple-list">${linked.map(l => `<li>
        <strong>${esc(l.deviceId)}</strong>
        <span>${l.plant ? `<a href="#/plant/${esc(l.plant.id)}">${esc(l.plant.name)}</a>` : "—"}</span>
        <span>${l.st?.lastSyncAt ? `آخر مزامنة ${fmtAge(l.st.lastSyncAt)}` : "لم يُزامن"}${l.seen ? ` · برنامج ${esc(l.seen.firmwareVersion)}` : ""}</span>
        ${l.st && l.st.gaps.length ? `<span class="warn">${l.st.gaps.filter(g => g.overwrittenOnDevice).length ? "قراءات قديمة حُذفت من الجهاز لامتلائه" : "فجوة في التسلسل"}</span>` : ""}
      </li>`).join("")}</ul>` : `<p class="empty">لا يوجد جهاز مربوط بعد.</p>`}
    </section>`;
}

function loginView(): string {
  return `<section class="onboard auth">
      <h1>نبتة</h1>
      <p>سجّل دخولك ببريدك لتجد نباتاتك وقراءاتها على أي جوال أو كمبيوتر.</p>
      <form id="auth-form" class="form" novalidate>
        <label class="wide">البريد الإلكتروني<input name="email" type="email" autocomplete="email" inputmode="email" dir="ltr" required></label>
        <label class="wide">كلمة المرور<input name="password" type="password" autocomplete="current-password" minlength="6" dir="ltr" required></label>
        <div class="actions wide">
          <button class="btn primary" name="mode" value="in" ${ui.busy ? "disabled" : ""}>دخول</button>
          <button class="btn" name="mode" value="up" ${ui.busy ? "disabled" : ""}>إنشاء حساب</button>
        </div>
        <p class="wide"><button type="button" class="link-btn" data-action="reset">نسيت كلمة المرور؟</button></p>
      </form>
      <p class="hint"><button type="button" class="link-btn" data-action="guest">استخدم التطبيق بدون حساب</button> — البيانات تبقى على هذا الجهاز فقط.</p>
    </section>`;
}

function syncLabel(): string {
  switch (account.status) {
    case "syncing": return "جارٍ المزامنة…";
    case "ok": return account.lastSyncAt ? `متزامن · ${fmtAge(account.lastSyncAt)}` : "متزامن";
    case "offline": return "دون اتصال · التغييرات تُرفع عند عودة الإنترنت";
    case "error": return "تعذّرت المزامنة · سيُعاد تلقائيًا";
    default: return "";
  }
}

function accountPanel(): string {
  if (!account.enabled) return "";
  if (!account.user) return `<section class="panel"><h2>الحساب</h2>
      <p>أنت تستخدم التطبيق بدون حساب: البيانات على هذا الجهاز فقط. سجّل دخولك لحفظها في حسابك والوصول لها من أي جهاز.</p>
      <p><a class="btn primary" href="#/login">تسجيل الدخول</a></p></section>`;
  return `<section class="panel"><h2>الحساب</h2>
      <p>مسجّل باسم <strong dir="ltr">${esc(account.user.email ?? "")}</strong>. بياناتك محفوظة في حسابك، وتظهر على أي جهاز تسجّل منه.</p>
      <p class="hint" id="sync-line">${esc(syncLabel())}</p>
      <div class="actions">
        <button class="btn" data-action="sync-now" ${account.status === "syncing" ? "disabled" : ""}>زامن الآن</button>
        <button class="btn danger" data-action="sign-out">${ui.confirmSignOut ? "اضغط مرة ثانية: تُحذف البيانات من هذا الجهاز وتبقى في حسابك" : "تسجيل الخروج"}</button>
      </div></section>`;
}

async function settingsView(): Promise<string> {
  const plants = await listPlants();
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : null;
  const est = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  const demoLinks = (await listSettings("device:")).filter(l => String(l.value).startsWith("DEMO-"));
  return `<section class="page-head"><h1>الإعدادات</h1></section>
    ${accountPanel()}
    <section class="panel">
      <h2>البيانات على هذا الجهاز</h2>
      <p>${account.user ? "نسخة من بيانات حسابك محفوظة في هذا المتصفح، فالتطبيق يعمل دون إنترنت ويرفع التغييرات عند عودة الاتصال." : "البيانات في متصفح هذا الجوال أو الكمبيوتر فقط. التطبيق يعمل دون إنترنت بعد أول فتح."}</p>
      <p>${persisted === null ? "" : persisted ? "المتصفح لن يحذف البيانات تلقائيًا." : "المتصفح قد يحذف البيانات عند امتلاء التخزين."}${est?.usage !== undefined ? ` المستخدم: ${fmtNumber((est.usage ?? 0) / 1024, 0)} كيلوبايت.` : ""}</p>
      ${persisted === false ? `<button class="btn" data-action="persist">اطلب حفظ البيانات دائمًا</button>` : ""}
    </section>
    <section class="panel">
      <h2>بيانات تجريبية</h2>
      <p>تملأ نبتة بلا جهاز بأسبوع من قراءات مصطنعة موسومة «تجريبي»، لمعاينة الرسوم فقط. لا تُرفع للحساب.</p>
      <form id="demo-form" class="form inline">
        <label>النبتة<select name="plant">${plants.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select></label>
        <button class="btn" ${plants.length ? "" : "disabled"}>أضف أسبوعًا تجريبيًا</button>
      </form>
      ${demoLinks.length ? `<button class="btn danger" data-action="clear-demo">احذف كل البيانات التجريبية</button>` : ""}
    </section>
    <section class="panel"><h2>عن التطبيق</h2><p>نبتة ${APP_VERSION} · بروتوكول الجهاز 1.1. لم يُختبر بعد على جهاز نبتة حقيقي.</p></section>`;
}

// ------------------------------------------------------------------ router
type Route = { name: string; id?: string };
function route(): Route {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "plant" && parts[1]) return { name: parts[2] ?? "plant", id: decodeURIComponent(parts[1]) };
  return { name: parts[0] ?? "home" };
}

let renderSeq = 0;
export async function render(): Promise<void> {
  const seq = ++renderSeq;
  let r = route();
  if (!account.ready) { view().innerHTML = `<p class="empty">جارٍ الفتح…</p>`; return; }
  const needLogin = account.enabled && !account.user && !account.guest;
  if (needLogin || r.name === "login") r = account.user ? { name: "home" } : { name: "login" };
  document.body.classList.toggle("is-login", r.name === "login");
  const html = r.name === "login" ? loginView()
    : r.name === "plants" ? await plantsView()
    : r.name === "device" ? await deviceView()
    : r.name === "settings" ? await settingsView()
    : r.name === "plant" ? await plantView(r.id!)
    : r.name === "edit" ? await editView(r.id!)
    : r.name === "calibrate" ? await calibrateView(r.id!)
    : await homeView();
  if (seq !== renderSeq) return;               // a newer navigation won the race
  view().innerHTML = html;
  const navKey = r.name === "plant" || r.name === "edit" || r.name === "calibrate" ? "plants" : r.name;
  document.querySelectorAll<HTMLAnchorElement>(".nav a").forEach(a => {
    if (a.dataset.nav === navKey) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
}

// ------------------------------------------------------------------ actions
async function onSubmit(e: SubmitEvent) {
  const form = e.target as HTMLFormElement;
  e.preventDefault();
  const fd = new FormData(form);
  const str = (k: string) => String(fd.get(k) ?? "").trim();
  try {
    if (form.id === "auth-form") {
      const mode = (e.submitter as HTMLButtonElement | null)?.value ?? "in";
      const email = str("email"), password = String(fd.get("password") ?? "");
      if (!email || !password) { notify("اكتب البريد وكلمة المرور.", "error"); return; }
      ui.busy = true;
      try {
        if (mode === "up") await signUp(email, password); else await signIn(email, password);
        notify(mode === "up" ? "أُنشئ حسابك. بياناتك تُحفظ فيه الآن." : "أهلًا بك.");
        location.hash = "#/";
      } catch (err) { notify(await authErrorText(err), "error"); }
      return;
    }
    if (form.id === "plant-form") {
      const now = Date.now();
      const p: Plant = { id: crypto.randomUUID(), name: str("name"), createdAt: now, updatedAt: now };
      if (str("species")) p.species = str("species");
      if (str("location")) p.location = str("location");
      await putPlant(p);
      notify(`أُضيفت ${p.name}.`);
      location.hash = `#/plant/${p.id}`;
    } else if (form.id === "edit-form") {
      const old = (await getPlant(form.dataset.id!))!;
      const p: Plant = { id: old.id, name: str("name"), createdAt: old.createdAt, updatedAt: Date.now() };
      if (str("species")) p.species = str("species");
      if (str("location")) p.location = str("location");
      if (str("notes")) p.notes = str("notes");
      if (str("threshold")) p.thresholdPercent = Number(str("threshold"));
      await putPlant(p);
      notify("حُفظت التعديلات.");
      location.hash = `#/plant/${p.id}`;
    } else if (form.id === "cal-form") {
      const id = form.dataset.id!;
      const dry = Number(str("dry")), wet = Number(str("wet"));
      await saveCalibration({ plantId: id, vDryMv: dry, vWetMv: wet, calibratedAt: Date.now(), version: 1 });
      delete ui.calDraft[id];
      notify("حُفظت المعايرة. الرطوبة تُحسب الآن لكل القراءات بهذه القيم.");
      location.hash = `#/plant/${id}`;
    } else if (form.id === "sync-form") {
      await runSync(str("plant"));
    } else if (form.id === "csv-form") {
      const file = (form.elements.namedItem("file") as HTMLInputElement).files?.[0];
      if (!file) return;
      ui.busy = true; await render();
      const res = await importDeviceCsv(await file.text(), str("plant"));
      await linkDevice(str("plant"), res.deviceId);
      notify(`استُورد الملف: ${res.received} قراءة جديدة من ${res.deviceId}.`);
    } else if (form.id === "demo-form") {
      await addDemoWeek(str("plant"));
    }
  } catch (err) {
    notify(err instanceof Error && /300mV/.test(err.message) ? "لم تُحفظ: القراءة الجافة يجب أن تزيد عن الرطبة بـ 300 mV على الأقل." : errorText(err), "error");
  } finally {
    ui.busy = false;
    if (form.id !== "auth-form") requestSync();
    if (!["plant-form", "edit-form", "cal-form", "auth-form"].includes(form.id)) await render();
  }
}

async function runSync(plantId: string) {
  const c = ui.ble;
  if (!c) return;
  ui.busy = true; ui.progress = "جارٍ المزامنة…"; await render();
  try {
    const r = await syncDevice(c.t, "ble", plantId, {
      onPage: p => { ui.progress = `جارٍ المزامنة… ${fmtNumber(p.received)} قراءة`; const el = $(".progress"); if (el) el.textContent = ui.progress; }
    });
    await linkDevice(plantId, r.deviceId);
    requestSync(100);
    const lost = r.gaps.filter(g => g.overwrittenOnDevice).length;
    notify(`تمت المزامنة: ${fmtNumber(r.received)} قراءة جديدة.${lost ? " بعض القراءات القديمة حُذفت من الجهاز لامتلاء سجله." : ""}${r.ackError ? " لم يصل التأكيد للجهاز، وسيُعاد في المزامنة القادمة." : ""}`);
    c.live = await c.t.getLive().catch(() => c.live);
  } catch (e) {
    notify(errorText(e), "error");
  } finally {
    ui.progress = ""; ui.busy = false;
  }
}

async function connect() {
  ui.busy = true; await render();
  const t = new NabtaBleTransport();
  try {
    await t.connect();
    const info = await t.getInfo();
    const live = await t.getLive();
    ui.ble = { t, info, live };
    const seen: DeviceSeen = { deviceId: info.deviceId, firmwareVersion: info.firmwareVersion, protocol: `${info.protocolMajor}.${info.protocolMinor}`, bootId: info.bootId, flags: info.flags, seenAt: Date.now() };
    await putSetting(`seen:${info.deviceId}`, seen);
    notify(`اتصلت بـ ${info.deviceId}.`);
  } catch (e) {
    t.disconnect();
    notify(errorText(e), "error");
  } finally {
    ui.busy = false;
    await render();
  }
}

async function addDemoWeek(plantId: string) {
  const existing = await getSetting<string>(`device:${plantId}`);
  if (existing && !existing.startsWith("DEMO-")) { notify("هذه النبتة مربوطة بجهاز حقيقي؛ لا تُضاف لها بيانات تجريبية.", "error"); return; }
  const deviceId = existing ?? `DEMO-${plantId.slice(0, 8).toUpperCase()}`;
  const cal = await getCalibration(plantId);
  const now = Date.now(), start = now - 7 * 24 * 3600e3;
  const dry = cal?.vDryMv ?? 1800, wet = cal?.vWetMv ?? 1200;
  const rows: Reading[] = [];
  let m = 70;
  for (let i = 0, t = start; t <= now; i++, t += 900e3) {
    m -= 0.35 + Math.random() * 0.1;
    if (m < 35) m = 78;                               // a watering
    const mv = Math.round(dry - (m / 100) * (dry - wet));
    const res = cal ? calculateMoisture(mv, cal.vDryMv, cal.vWetMv) : null;
    rows.push({ deviceId, bootId: 1, sequence: i, timestampMs: t, moisturePercent: res?.status === "valid" ? res.moisturePercent : null,
      sensorMv: mv, batteryMv: Math.round(4100 - i * 0.4), rawAdc: Math.round(mv / 2500 * 4095), flags: 0,
      source: "demo", receivedAt: now, quality: res?.status === "valid" ? "valid" : "uncalibrated" });
  }
  await saveReadings(rows);
  await linkDevice(plantId, deviceId);
  notify("أُضيف أسبوع من البيانات التجريبية الموسومة.");
}

async function onClick(e: MouseEvent) {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-action],[data-range],[data-metric],[data-cal]");
  if (!el) return;
  if (el.dataset.range) { ui.range = el.dataset.range as RangeKey; await render(); return; }
  if (el.dataset.metric) { ui.metric = el.dataset.metric as Metric; await render(); return; }
  if (el.dataset.cal) {
    const form = $<HTMLFormElement>("#cal-form")!;
    const id = form.dataset.id!;
    const draft = ui.calDraft[id] ?? (ui.calDraft[id] = {});
    const fd = new FormData(form);
    if (fd.get("dry")) draft.dry = Number(fd.get("dry"));
    if (fd.get("wet")) draft.wet = Number(fd.get("wet"));
    draft[el.dataset.cal as "dry" | "wet"] = Number(el.dataset.mv);
    await render(); return;
  }
  switch (el.dataset.action) {
    case "connect": await connect(); break;
    case "disconnect": ui.ble?.t.disconnect(); ui.ble = null; await render(); break;
    case "export": {
      const id = el.dataset.device;
      if (id) downloadReadingsCsv(await getReadings(id), `nabta-${id}.csv`);
      break;
    }
    case "delete-plant": {
      const id = el.dataset.id!;
      if (ui.confirmDelete !== id) { ui.confirmDelete = id; await render(); return; }
      ui.confirmDelete = "";
      await deletePlant(id);
      requestSync();
      notify("حُذفت النبتة. قراءات جهازها ما زالت محفوظة.");
      location.hash = "#/plants";
      break;
    }
    case "persist": await navigator.storage.persist(); await render(); break;
    case "guest": await continueAsGuest(); location.hash = "#/"; await render(); break;
    case "reset": {
      const email = ($<HTMLInputElement>("#auth-form input[name=email]")?.value ?? "").trim();
      if (!email) { notify("اكتب بريدك أولًا ثم اضغط «نسيت كلمة المرور؟».", "error"); break; }
      try { await resetPassword(email); notify("أرسلنا رابط تغيير كلمة المرور إلى بريدك."); }
      catch (err) { notify(await authErrorText(err), "error"); }
      break;
    }
    case "sync-now": await syncNowFromUi(); break;
    case "sign-out": {
      if (!ui.confirmSignOut) { ui.confirmSignOut = true; await render(); break; }
      ui.confirmSignOut = false;
      await signOutAndClear();
      notify("خرجت من حسابك. بياناتك محفوظة فيه.");
      location.hash = "#/login";
      await render();
      break;
    }
    case "clear-demo": {
      for (const l of await listSettings("device:")) {
        const id = String(l.value);
        if (id.startsWith("DEMO-")) { await deleteDemoReadings(id); await deleteSetting(l.key); }
      }
      notify("حُذفت البيانات التجريبية.");
      await render();
      break;
    }
  }
}

function onInput(e: Event) {
  const input = e.target as HTMLInputElement;
  const form = input.form;
  if (form?.id !== "cal-form") return;
  const id = form.dataset.id!;
  const d = ui.calDraft[id] ?? (ui.calDraft[id] = {});
  if (input.name === "dry" || input.name === "wet") {
    if (input.value === "") delete d[input.name]; else d[input.name] = Number(input.value);
  }
}

export function start(root: HTMLElement): void {
  root.innerHTML = `<header class="appbar">
      <a class="brand" href="#/"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21V11m0 0c0-4 3-7 8-7 0 5-3 8-8 7Zm0 0C12 7 9 4 4 4c0 5 3 8 8 7Z"/></svg>نبتة</a>
      <span id="offline" class="offline" hidden>دون اتصال · البيانات محفوظة هنا</span>
      <span id="sync-pill" class="offline" hidden></span>
    </header>
    <nav class="nav" aria-label="الأقسام">
      <a href="#/" data-nav="home">الرئيسية</a>
      <a href="#/plants" data-nav="plants">النباتات</a>
      <a href="#/device" data-nav="device">الجهاز</a>
      <a href="#/settings" data-nav="settings">الإعدادات</a>
    </nav>
    <main id="view" tabindex="-1"></main>
    <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>`;
  const offline = $("#offline")!;
  const syncOnline = () => { offline.hidden = navigator.onLine; };
  window.addEventListener("online", syncOnline);
  window.addEventListener("offline", syncOnline);
  syncOnline();
  root.addEventListener("submit", e => { void onSubmit(e as SubmitEvent); });
  root.addEventListener("click", e => { void onClick(e); });
  root.addEventListener("input", onInput);
  window.addEventListener("hashchange", () => { ui.confirmDelete = ""; void render().then(() => view().focus({ preventScroll: true })); });
  const pill = $("#sync-pill")!;
  const showPill = () => {
    const t = account.user && (account.status === "syncing" || account.status === "error") ? syncLabel() : "";
    pill.textContent = t; pill.hidden = !t;
    const line = $("#sync-line"); if (line) line.textContent = syncLabel();
  };
  onAccount(why => {
    showPill();
    if (why === "auth") void render();
    // New data from another phone: refresh, unless the person is typing in a form.
    if (why === "data" && !document.activeElement?.closest("form")) void render();
  });
  render().catch(err => { view().innerHTML = `<p class="empty">تعذّر فتح التطبيق: ${esc(err?.message ?? err)}</p>`; });
  void startAccount().then(() => render());
}
