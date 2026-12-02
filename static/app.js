(() => {
  const $ = (id) => document.getElementById(id);
  const fmt = (v, d = 3) => (v === null || v === undefined || Number.isNaN(v)) ? '—'
    : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: Math.min(d, 2) });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let OPT = null;
  let chart = null;

  // ------------------------------------------------------------ select helpers
  function fill(select, items, keep) {
    const prev = keep ? select.value : null;
    select.innerHTML = items.map((i) => `<option value="${esc(i)}">${esc(i)}</option>`).join('');
    if (prev && items.includes(prev)) select.value = prev;
  }

  function fillGrouped(select, groups, keep) {
    const prev = keep ? select.value : null;
    const all = [];
    select.innerHTML = groups.filter((g) => g.items.length).map((g) => {
      all.push(...g.items);
      return `<optgroup label="${esc(g.label)}">${g.items.map((i) => `<option value="${esc(i)}">${esc(i)}</option>`).join('')}</optgroup>`;
    }).join('');
    if (prev && all.includes(prev)) select.value = prev;
  }

  function refreshStates() {
    const zone = $('zone').value;
    const all = $('all-states').checked;
    let states = zone ? OPT.zones[zone].slice().sort() : (all ? OPT.states : OPT.nigerian_states);
    $('zone').disabled = all;
    if (all) { $('zone').value = ''; states = OPT.states; }
    fill($('state'), states, true);
    refreshCrops();
  }

  function refreshCrops() {
    const state = $('state').value;
    const withHist = OPT.crops_by_state[state] || [];
    const others = OPT.crops.filter((c) => !withHist.includes(c));
    fillGrouped($('crop'), [
      { label: `Has history in ${state}`, items: withHist },
      { label: 'Other crops (no local history)', items: others },
    ], true);
    refreshSeasons();
  }

  function refreshSeasons() {
    const state = $('state').value;
    const crop = $('crop').value;
    const local = OPT.seasons_by_state_crop[`${state}|${crop}`] || [];
    const general = (OPT.crop_seasons[crop] || OPT.seasons).filter((s) => !local.includes(s));
    fillGrouped($('season'), [
      { label: 'Recorded for this state', items: local },
      { label: 'Other seasons for this crop', items: general },
    ], true);
  }

  // ------------------------------------------------------------ result rendering
  function renderResult(r) {
    $('result-empty').hidden = true;
    $('result-body').hidden = false;

    $('r-context').textContent = `${r.state}${r.zone !== 'Other' ? ' · ' + r.zone : ''} · ${r.season} season`;
    $('r-title').textContent = `${r.crop} forecast for ${r.year}`;

    const rel = $('r-reliability');
    rel.className = `badge ${r.reliability}`;
    rel.textContent = { high: 'High reliability', medium: 'Medium reliability', low: 'Low reliability' }[r.reliability];

    $('r-yield').textContent = fmt(r.predicted_yield, 3);
    $('r-interval').textContent = `${fmt(r.interval_90[0], 3)} – ${fmt(r.interval_90[1], 3)}`;
    $('r-prod').textContent = fmt(r.expected_production, 1);
    $('r-prod-int').textContent = `range ${fmt(r.production_interval[0], 1)} – ${fmt(r.production_interval[1], 1)} t on ${fmt(r.area_ha, 0)} ha`;

    if (r.persistence_baseline !== null) {
      $('r-persist').textContent = fmt(r.persistence_baseline, 3);
      const diff = r.persistence_baseline > 0 ? ((r.predicted_yield / r.persistence_baseline) - 1) * 100 : null;
      $('r-persist-s').textContent = `observed in ${r.last_observed_year}` + (diff !== null ? ` · forecast ${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%` : '');
    } else {
      $('r-persist').textContent = '—';
      $('r-persist-s').textContent = 'no earlier observation';
    }

    // interval bar
    const lo = r.interval_90[0], hi = r.interval_90[1];
    const span = Math.max(hi - lo, 1e-9);
    const min = lo - span * 0.35, max = hi + span * 0.35;
    const pct = (v) => ((v - min) / (max - min)) * 100;
    $('r-band').style.left = pct(lo) + '%';
    $('r-band').style.width = (pct(hi) - pct(lo)) + '%';
    $('r-dot').style.left = pct(r.predicted_yield) + '%';
    $('r-lo').textContent = `${fmt(lo, 3)} t/ha`;
    $('r-hi').textContent = `${fmt(hi, 3)} t/ha`;

    // models
    const chips = Object.entries(r.individual_models).map(([n, v]) =>
      `<div class="model-chip"><span class="n">${esc(n)}</span><span class="v">${fmt(v, 3)} t/ha</span></div>`);
    chips.push(`<div class="model-chip final"><span class="n">${esc(r.model)} (final)</span><span class="v">${fmt(r.predicted_yield, 3)} t/ha</span></div>`);
    $('r-models').innerHTML = chips.join('');

    const notes = [];
    if (r.history_years_used === 0) notes.push('This series has no earlier records, so the forecast falls back to the crop\'s average yield and is uncertain.');
    else notes.push(`Built from ${r.history_years_used} earlier year(s) of records; the most recent is ${r.last_observed_year}.`);
    if (r.last_observed_year && r.year - r.last_observed_year > 3) notes.push(`The last record is ${r.year - r.last_observed_year} years before the forecast year, so treat this as a long-range estimate.`);
    notes.push('When the models agree closely, the forecast is more reliable.');
    $('r-note').textContent = notes.join(' ');

    renderChart(r);
  }

  const errorBarPlugin = {
    id: 'forecastErrorBar',
    afterDatasetsDraw(c) {
      const meta = c.getDatasetMeta(1);
      const r = c.$forecast;
      if (!meta || !meta.data.length || !r) return;
      const { ctx, scales: { y } } = c;
      const x = meta.data[0].x;
      const top = y.getPixelForValue(r.interval_90[1]);
      const bot = y.getPixelForValue(r.interval_90[0]);
      ctx.save();
      ctx.strokeStyle = '#E8A317';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x, top); ctx.lineTo(x, bot);
      ctx.moveTo(x - 7, top); ctx.lineTo(x + 7, top);
      ctx.moveTo(x - 7, bot); ctx.lineTo(x + 7, bot);
      ctx.stroke();
      ctx.restore();
    },
  };

  function renderChart(r) {
    if (typeof Chart === 'undefined') return;
    const hist = r.history.filter((h) => h.year < r.year).map((h) => ({ x: h.year, y: h.yield }));
    const fc = [{ x: r.year, y: r.predicted_yield }];
    const link = hist.length ? [hist[hist.length - 1], fc[0]] : [];
    const data = {
      datasets: [
        { label: 'Observed yield', data: hist, borderColor: '#008751', backgroundColor: '#008751', tension: 0.25, pointRadius: 3.5, borderWidth: 2.5 },
        { label: 'Forecast', data: fc, borderColor: '#E8A317', backgroundColor: '#E8A317', pointRadius: 7, pointHoverRadius: 9, showLine: false },
        { label: 'Bridge', data: link, borderColor: '#E8A317', borderDash: [6, 5], borderWidth: 2, pointRadius: 0 },
      ],
    };
    const options = {
      responsive: true, maintainAspectRatio: false, animation: { duration: 400 },
      interaction: { mode: 'nearest', intersect: false },
      plugins: {
        legend: { labels: { filter: (i) => i.text !== 'Bridge', usePointStyle: true, boxWidth: 8, font: { family: 'Plus Jakarta Sans' } } },
        tooltip: {
          filter: (i) => i.dataset.label !== 'Bridge',
          callbacks: {
            label: (i) => i.datasetIndex === 1
              ? `Forecast: ${fmt(i.parsed.y, 3)} t/ha (90%: ${fmt(r.interval_90[0], 3)}–${fmt(r.interval_90[1], 3)})`
              : `Observed: ${fmt(i.parsed.y, 3)} t/ha`,
          },
        },
      },
      scales: {
        x: { type: 'linear', ticks: { stepSize: 1, callback: (v) => String(v), font: { family: 'Plus Jakarta Sans' } }, grid: { display: false } },
        y: { beginAtZero: true, title: { display: true, text: 't/ha' }, grid: { color: '#eef1ee' }, suggestedMax: r.interval_90[1] * 1.05 },
      },
    };
    if (chart) chart.destroy();
    chart = new Chart($('history-chart'), { type: 'line', data, options, plugins: [errorBarPlugin] });
    chart.$forecast = r;
    chart.update();
  }

  // ------------------------------------------------------------ sections
  async function loadZones() {
    const rows = await fetch('/api/zones').then((r) => r.json());
    const zones = Object.keys(OPT.zones);
    $('zone-cards').innerHTML = zones.map((z) => {
      const crops = rows.filter((r) => r.Zone === z);
      const cropRows = crops.length
        ? crops.map((c) => `<div class="crop-row"><span>${esc(c.Crop)}</span><b>${fmt(c.median_yield, 3)} t/ha</b></div>`).join('')
        : '<div class="crop-row"><span class="muted">No records</span></div>';
      return `<button type="button" class="zone" data-zone="${esc(z)}">
        <h3>${esc(z)}</h3>
        <p class="states">${OPT.zones[z].map(esc).join(' · ')}</p>
        ${cropRows}
      </button>`;
    }).join('');
    document.querySelectorAll('.zone').forEach((el) => el.addEventListener('click', () => {
      $('all-states').checked = false;
      $('zone').value = el.dataset.zone;
      refreshStates();
      document.getElementById('forecast').scrollIntoView({ behavior: 'smooth' });
    }));
  }

  async function loadModelInfo() {
    const info = await fetch('/api/model-info').then((r) => r.json());
    const tbody = document.querySelector('#comparison-table tbody');
    tbody.innerHTML = info.comparison.map((m) => {
      const imp = m['RMSE_log_improvement_vs_persistence_%'];
      const isBase = /Persistence|moving average/i.test(m.model);
      const cls = m.model === info.best_model ? 'best' : (isBase ? 'baseline' : '');
      const impTxt = m.model.startsWith('Persistence') ? 'baseline'
        : `<span class="${imp >= 0 ? 'pos' : 'neg'}">${imp >= 0 ? '+' : ''}${fmt(imp, 1)}%</span>`;
      return `<tr class="${cls}"><td>${esc(m.model)}${m.model === info.best_model ? ' ★' : ''}</td>
        <td>${fmt(m.RMSE, 2)}</td><td>${fmt(m.MAE, 2)}</td><td>${fmt(m.RMSE_log, 4)}</td><td>${fmt(m.R2_log, 4)}</td><td>${impTxt}</td></tr>`;
    }).join('');
    const w = info.ensemble_weights || {};
    $('weights').innerHTML = Object.keys(w).length
      ? Object.entries(w).map(([k, v]) => `<span>Ridge weight · ${esc(k)}: ${v}</span>`).join('') : '';
  }

  async function loadLog() {
    const rows = await fetch('/api/forecasts').then((r) => r.json());
    const tbody = document.querySelector('#log-table tbody');
    if (!rows.length) return;
    tbody.innerHTML = rows.map((r) => `<tr>
      <td>${esc(r.created_at.replace('T', ' '))}</td><td>${esc(r.state)}</td><td>${esc(r.crop)}</td><td>${esc(r.season)}</td>
      <td>${r.year}</td><td>${fmt(r.area_ha, 0)}</td><td><b>${fmt(r.predicted_yield, 3)}</b></td>
      <td>${fmt(r.lower, 3)} – ${fmt(r.upper, 3)}</td><td><span class="badge ${esc(r.reliability)}">${esc(r.reliability)}</span></td></tr>`).join('');
  }

  // ------------------------------------------------------------ submit
  async function onSubmit(e) {
    e.preventDefault();
    const err = $('form-error');
    err.hidden = true;
    const payload = {
      state: $('state').value, crop: $('crop').value, season: $('season').value,
      year: $('year').value, area: $('area').value,
    };
    if (!payload.year || !payload.area || Number(payload.area) <= 0) {
      err.textContent = 'Enter a forecast year and a planted area greater than 0.';
      err.hidden = false;
      return;
    }
    const btn = $('submit-btn');
    btn.disabled = true; btn.classList.add('loading');
    btn.querySelector('.btn-label').textContent = 'Forecasting…';
    try {
      const res = await fetch('/api/predict', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Forecast failed');
      renderResult(data);
      loadLog();
      if (window.innerWidth < 980) $('result').scrollIntoView({ behavior: 'smooth' });
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false; btn.classList.remove('loading');
      btn.querySelector('.btn-label').textContent = 'Generate forecast';
    }
  }

  // ------------------------------------------------------------ init
  async function init() {
    OPT = await fetch('/api/options').then((r) => r.json());
    $('zone').insertAdjacentHTML('beforeend', Object.keys(OPT.zones).map((z) => `<option value="${esc(z)}">${esc(z)}</option>`).join(''));
    $('year').value = OPT.years[1] + 1;
    refreshStates();
    if ([...$('state').options].some((o) => o.value === 'Benue')) { $('state').value = 'Benue'; refreshCrops(); }
    if ([...$('crop').options].some((o) => o.value === 'Maize')) { $('crop').value = 'Maize'; refreshSeasons(); }

    $('zone').addEventListener('change', refreshStates);
    $('all-states').addEventListener('change', refreshStates);
    $('state').addEventListener('change', refreshCrops);
    $('crop').addEventListener('change', refreshSeasons);
    $('forecast-form').addEventListener('submit', onSubmit);

    loadZones();
    loadModelInfo();
    loadLog();
  }

  init().catch((e) => {
    $('form-error').textContent = 'Could not load options from the server: ' + e.message;
    $('form-error').hidden = false;
  });
})();
