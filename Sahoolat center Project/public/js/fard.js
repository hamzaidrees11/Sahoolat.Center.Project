const fardShell = document.querySelector('#fard-page-shell');

if (fardShell) {
  const loading = document.querySelector('#fard-page-loading');
  const pageMessage = document.querySelector('#fard-page-message');
  const parcelSelect = document.querySelector('#parcel-select');
  const purposeSelect = document.querySelector('#purpose-select');
  const antiFraud = document.querySelector('#fard-anti-fraud');
  const duplicateBanner = document.querySelector('#duplicate-banner');
  const generateButton = document.querySelector('#generate-challan');
  const generateButtonLabel = generateButton.textContent;
  const paymentStep = document.querySelector('#payment-step');
  const confirmButton = document.querySelector('#confirm-payment');
  const confirmButtonLabel = confirmButton.textContent;
  let parcels = [];
  let currentChallan = null;
  let currentSuccess = null;

  function showMessage(message) {
    pageMessage.textContent = message;
    pageMessage.hidden = !message;
  }

  async function requestJson(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await response.json();
    if (response.status === 401) {
      window.location.replace('/login.html');
      throw new Error('Please login first');
    }
    if (!response.ok) {
      const error = new Error(data.message || 'Request failed.');
      error.status = response.status;
      error.details = data;
      throw error;
    }
    return data;
  }

  function updatePreview() {
    const purpose = purposeSelect.value;
    const rules = purpose === 'Personal Record'
      ? { fee: 500, days: 30 }
      : { fee: 1000, days: 15 };
    document.querySelector('#fee-preview').textContent =
      `Fee: Rs. ${rules.fee.toLocaleString('en-US')} | Validity: ${rules.days} days | Treasury: KP Land Revenue — NBP Demo Treasury`;
    const parcel = parcels.find((item) => item.id === Number(parcelSelect.value));
    const blocked = purpose === 'Sale / Registry' && parcel &&
      (Number(parcel.is_disputed) || Number(parcel.is_mortgaged) ||
        String(parcel.status).toLowerCase() !== 'active');
    antiFraud.hidden = !blocked;
    antiFraud.textContent = blocked
      ? 'Sale / Registry blocked: this parcel is disputed, mortgaged, or locked.'
      : '';
    generateButton.disabled = Boolean(blocked);
    duplicateBanner.hidden = true;
  }

  function renderParcelOptions() {
    const existing = new URLSearchParams(window.location.search).get('land_id');
    parcelSelect.replaceChildren(new Option('Select a parcel', ''));
    parcels.forEach((parcel) => {
      const option = new Option(
        `Khasra ${parcel.khasra_no} — ${parcel.moza_name} — ${parcel.formatted_area}`,
        String(parcel.id)
      );
      parcelSelect.appendChild(option);
    });
    if (existing && parcels.some((parcel) => String(parcel.id) === existing)) {
      parcelSelect.value = existing;
    }
    updatePreview();
  }

  async function loadEligible() {
    const cnic = document.querySelector('#lookup-cnic')?.value.trim();
    const khasra = document.querySelector('#lookup-khasra')?.value.trim();
    const query = cnic ? `?cnic=${encodeURIComponent(cnic)}`
      : khasra ? `?khasra_no=${encodeURIComponent(khasra)}`
      : '';
    const data = await requestJson(`/api/fards/eligible-parcels${query}`);
    parcels = data.parcels || [];
    renderParcelOptions();
  }

  function addTableText(cell, text) {
    cell.textContent = text == null ? '-' : String(text);
  }

  async function refreshTables() {
    const data = await requestJson('/api/fards/my');
    const pendingBody = document.querySelector('#pending-table');
    pendingBody.replaceChildren();
    (data.pending_challans || []).forEach((item) => {
      const row = document.body ? document.createElement('tr') : null;
      const parcel = parcels.find((entry) => entry.id === Number(item.land_record_id));
      [item.psid, parcel?.khasra_no || item.land_record_id, item.purpose,
        `Rs. ${Number(item.fee_amount).toLocaleString('en-US')}`, item.status].forEach((value) => {
        const cell = document.createElement('td');
        addTableText(cell, value);
        row.appendChild(cell);
      });
      const action = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-primary';
      button.textContent = 'Pay Now via 1Bill';
      button.addEventListener('click', () => showPayment(item));
      action.appendChild(button);
      row.appendChild(action);
      pendingBody.appendChild(row);
    });

    const issuedBody = document.querySelector('#issued-table');
    issuedBody.replaceChildren();
    (data.issued_fards || []).forEach((item) => {
      const row = document.createElement('tr');
      const statusClass = item.status === 'Revoked' ? 'badge-revoked'
        : item.status === 'Expired' ? 'badge-expired' : 'badge-verified';
      [
        item.doc_id,
        item.purpose,
        item.psid,
      ].forEach((value) => {
        const cell = document.createElement('td');
        addTableText(cell, value);
        row.appendChild(cell);
      });
      const statusCell = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = `badge ${statusClass}`;
      badge.textContent = item.status;
      statusCell.appendChild(badge);
      row.appendChild(statusCell);
      const validCell = document.createElement('td');
      addTableText(validCell, item.valid_until ? new Date(item.valid_until).toLocaleString() : '-');
      row.appendChild(validCell);
      const action = document.createElement('td');
      const download = document.createElement('button');
      download.type = 'button';
      download.className = 'btn btn-outline';
      download.textContent = 'Download PDF';
      download.addEventListener('click', () => downloadFard(item.doc_id));
      const verify = document.createElement('a');
      verify.className = 'btn btn-outline';
      verify.href = `/verify.html?id=${encodeURIComponent(item.doc_id)}`;
      verify.textContent = 'Verify';
      action.append(download, verify);
      row.appendChild(action);
      issuedBody.appendChild(row);
    });
  }

  function showPayment(challan) {
    currentChallan = challan;
    document.querySelector('#challan-psid').textContent = challan.psid;
    document.querySelector('#challan-fee').textContent = `Rs. ${Number(challan.fee_amount).toLocaleString('en-US')}`;
    document.querySelector('#challan-treasury').textContent = challan.treasury_head;
    paymentStep.hidden = false;
    paymentStep.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function generateChallan() {
    if (generateButton.disabled) return;
    showMessage('');
    duplicateBanner.hidden = true;
    const landRecordId = Number(parcelSelect.value);
    if (!landRecordId) {
      showMessage('Select a parcel first.');
      return;
    }
    generateButton.disabled = true;
    generateButton.textContent = 'Generating challan...';
    try {
      const data = await requestJson('/api/fards/challan', {
        method: 'POST',
        body: JSON.stringify({ land_record_id: landRecordId, purpose: purposeSelect.value, force_new: false }),
      });
      showPayment(data.challan);
    } catch (error) {
      if (error.status === 409 && error.details.duplicate_active) {
        duplicateBanner.hidden = false;
        const existing = error.details.existing_fard;
        duplicateBanner.textContent = `${error.details.message} `;
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'btn btn-outline';
        link.textContent = 'Download Existing Free';
        link.addEventListener('click', () => downloadFard(existing.doc_id));
        duplicateBanner.appendChild(link);
      } else {
        showMessage(error.message);
      }
    } finally {
      generateButton.textContent = generateButtonLabel;
      updatePreview();
    }
  }

  async function confirmPayment() {
    if (!currentChallan || confirmButton.disabled) return;
    confirmButton.disabled = true;
    confirmButton.textContent = 'Confirming payment...';
    showMessage('');
    try {
      const data = await requestJson('/api/fards/1bill-callback', {
        method: 'POST',
        body: JSON.stringify({ psid: currentChallan.psid, channel: document.querySelector('#payment-channel').value }),
      });
      currentSuccess = data.fard;
      document.querySelector('#success-doc-id').textContent = data.fard.doc_id;
      document.querySelector('#success-bank-ref').textContent = data.payment.bank_ref;
      document.querySelector('#success-psid').textContent = data.payment.psid;
      document.querySelector('#success-fee').textContent =
        `Rs. ${Number(data.payment.fee_amount).toLocaleString('en-US')}`;
      document.querySelector('#success-treasury').textContent = data.payment.treasury_head;
      document.querySelector('#success-valid-until').textContent = new Date(data.fard.valid_until).toLocaleString();
      document.querySelector('#verify-fard').href = `/verify.html?id=${encodeURIComponent(data.fard.doc_id)}`;
      document.querySelector('#success-card').hidden = false;
      paymentStep.hidden = true;
      await refreshTables();
      await loadEligible();
      document.querySelector('#success-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (error) {
      showMessage(error.message);
    } finally {
      confirmButton.textContent = confirmButtonLabel;
      confirmButton.disabled = false;
    }
  }

  function downloadFard(docId) {
    window.location.assign(`/api/fards/${encodeURIComponent(docId)}/download`);
  }

  parcelSelect.addEventListener('change', updatePreview);
  purposeSelect.addEventListener('change', updatePreview);
  generateButton.addEventListener('click', generateChallan);
  confirmButton.addEventListener('click', confirmPayment);
  document.querySelector('#copy-psid').addEventListener('click', async () => {
    await navigator.clipboard?.writeText(document.querySelector('#challan-psid').textContent);
  });
  document.querySelector('#download-fard').addEventListener('click', () => {
    if (currentSuccess) downloadFard(currentSuccess.doc_id);
  });
  document.querySelector('#print-receipt').addEventListener('click', () => window.print());
  document.querySelector('#logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    window.location.replace('/login.html');
  });
  document.querySelector('#lookup-button')?.addEventListener('click', loadEligible);

  async function loadPage() {
    loading.hidden = false;
    fardShell.hidden = true;
    try {
      const user = await window.loadLandPageSession();
      if (!user) return;
      if (['Counter Officer', 'Tehsildar', 'Admin'].includes(user.role)) {
        document.querySelector('#officer-lookup').hidden = false;
      }
      await loadEligible();
      await refreshTables();
      fardShell.hidden = false;
      loading.hidden = true;
    } catch (error) {
      loading.querySelector('p').textContent = error.message || 'Unable to load Fard services.';
    }
  }

  window.addEventListener('pageshow', loadPage);
}
