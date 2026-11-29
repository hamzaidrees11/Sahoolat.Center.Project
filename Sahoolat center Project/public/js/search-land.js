const landSearchForm = document.querySelector('#land-search-form');

if (landSearchForm) {
  const shell = document.querySelector('#land-page-shell');
  const loading = document.querySelector('#land-page-loading');
  const pageMessage = document.querySelector('#land-page-message');
  const provinceSelect = document.querySelector('#province-select');
  const districtSelect = document.querySelector('#district-select');
  const tehsilSelect = document.querySelector('#tehsil-select');
  const mozaSelect = document.querySelector('#moza-select');
  const resultBody = document.querySelector('#search-results-body');
  const resultCount = document.querySelector('#search-results-count');
  const emptyState = document.querySelector('#search-empty-state');
  const filterNames = [
    'province_id',
    'district_id',
    'tehsil_id',
    'moza_id',
    'khewat_no',
    'khatooni_no',
    'khasra_no',
    'owner_name',
  ];
  const optionRequests = { districts: 0, tehsils: 0, mozas: 0 };

  function showMessage(message) {
    pageMessage.textContent = message;
    pageMessage.hidden = !message;
  }

  async function fetchJson(url) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (response.status === 401) {
      window.location.replace('/login.html');
      return null;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'The land request failed.');
    return data;
  }

  function resetSelect(select, label, disabled) {
    select.replaceChildren(new Option(label, ''));
    select.value = '';
    select.disabled = disabled;
  }

  function fillSelect(select, records, label) {
    resetSelect(select, label, false);
    records.forEach((record) => select.add(new Option(record.name, record.id)));
  }

  async function loadChildOptions(endpoint, parentId, select, label, requestKey, parameterName) {
    const requestId = ++optionRequests[requestKey];
    resetSelect(select, label, !parentId);
    if (!parentId) return;
    try {
      const records = await fetchJson(`${endpoint}?${parameterName}=${encodeURIComponent(parentId)}`);
      if (requestId !== optionRequests[requestKey] || !records) return;
      fillSelect(select, records, label);
    } catch (error) {
      showMessage(error.message);
    }
  }

  function createCell(content) {
    const cell = document.createElement('td');
    cell.textContent = content;
    return cell;
  }

  function addStatusBadge(container, label, isWarning) {
    const badge = document.createElement('span');
    badge.className = `badge ${isWarning ? 'badge-warning' : 'badge-verified'} land-status-badge`;
    badge.textContent = label;
    container.appendChild(badge);
  }

  function renderStatuses(row, cell) {
    const active = String(row.status).toLowerCase() === 'active';
    if (row.status) addStatusBadge(cell, row.status, !active);
    if (Number(row.is_mortgaged)) addStatusBadge(cell, 'Mortgaged', true);
    if (Number(row.is_disputed)) addStatusBadge(cell, 'Disputed', true);
    if (!row.status && !Number(row.is_mortgaged) && !Number(row.is_disputed)) {
      cell.textContent = 'Not available';
    }
  }

  function renderRecords(records) {
    resultBody.replaceChildren();
    records.forEach((record) => {
      const row = document.createElement('tr');
      const location = [record.moza_name, record.tehsil_name, record.district_name, record.province_name]
        .filter(Boolean).join(', ');
      const parcelNumbers = `${record.khewat_no} / ${record.khatooni_no} / ${record.khasra_no}`;
      const ownerName = record.owner_name || 'No current owner on record';
      const ownerCell = document.createElement('td');
      const ownerLabel = document.createElement('div');
      const ownerCnic = document.createElement('small');
      ownerLabel.textContent = ownerName;
      ownerCnic.textContent = record.owner_cnic ? `CNIC: ${record.owner_cnic}` : '';
      ownerCell.append(ownerLabel, ownerCnic);

      const statusCell = document.createElement('td');
      statusCell.className = 'land-status-list';
      renderStatuses(record, statusCell);

      const historyCell = document.createElement('td');
      const historyButton = document.createElement('button');
      historyButton.type = 'button';
      historyButton.className = 'btn btn-outline';
      historyButton.textContent = 'View History';
      historyButton.dataset.historyId = record.id;
      historyCell.appendChild(historyButton);

      row.append(
        createCell(location || 'Not available'),
        createCell(parcelNumbers),
        createCell(record.formatted_area),
        ownerCell,
        statusCell,
        historyCell
      );
      resultBody.appendChild(row);
    });
    resultCount.textContent = `${records.length} parcel${records.length === 1 ? '' : 's'} found.`;
    emptyState.hidden = records.length > 0;
  }

  async function searchRecords() {
    showMessage('');
    resultCount.textContent = 'Searching land records...';
    emptyState.hidden = true;
    const query = new URLSearchParams();
    const formData = new FormData(landSearchForm);
    filterNames.forEach((name) => {
      const value = String(formData.get(name) || '').trim();
      if (value) query.set(name, value);
    });
    try {
      const queryString = query.toString();
      const response = await fetchJson(`/api/lands/search${queryString ? `?${queryString}` : ''}`);
      if (!response) return;
      renderRecords(response.records);
    } catch (error) {
      resultBody.replaceChildren();
      resultCount.textContent = '';
      showMessage(error.message);
    }
  }

  provinceSelect.addEventListener('change', () => {
    resetSelect(tehsilSelect, 'All tehsils', true);
    resetSelect(mozaSelect, 'All mozas', true);
    optionRequests.tehsils += 1;
    optionRequests.mozas += 1;
    loadChildOptions('/api/lands/locations/districts', provinceSelect.value, districtSelect, 'All districts', 'districts', 'province_id');
  });
  districtSelect.addEventListener('change', () => {
    resetSelect(mozaSelect, 'All mozas', true);
    optionRequests.mozas += 1;
    loadChildOptions('/api/lands/locations/tehsils', districtSelect.value, tehsilSelect, 'All tehsils', 'tehsils', 'district_id');
  });
  tehsilSelect.addEventListener('change', () => {
    loadChildOptions('/api/lands/locations/mozas', tehsilSelect.value, mozaSelect, 'All mozas', 'mozas', 'tehsil_id');
  });

  landSearchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    searchRecords();
  });
  document.querySelector('#reset-search').addEventListener('click', () => {
    landSearchForm.reset();
    optionRequests.districts += 1;
    optionRequests.tehsils += 1;
    optionRequests.mozas += 1;
    resetSelect(districtSelect, 'All districts', true);
    resetSelect(tehsilSelect, 'All tehsils', true);
    resetSelect(mozaSelect, 'All mozas', true);
    showMessage('');
    searchRecords();
  });
  resultBody.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-history-id]');
    if (button) window.showOwnershipHistory(button.dataset.historyId, button);
  });

  document.querySelector('#logoutBtn').addEventListener('click', async (event) => {
    event.preventDefault();
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Unable to log out. Please try again.');
      window.location.replace('/login.html');
    } catch (error) {
      showMessage(error.message);
    }
  });

  async function loadSearchPage() {
    shell.hidden = true;
    loading.hidden = false;
    loading.querySelector('p').textContent = 'Checking your account...';
    try {
      const user = await window.loadLandPageSession();
      if (!user) return;
      if (provinceSelect.options.length === 1) {
        const provinces = await fetchJson('/api/lands/locations/provinces');
        if (!provinces) return;
        fillSelect(provinceSelect, provinces, 'All provinces');
      }
      await searchRecords();
      shell.hidden = false;
      loading.hidden = true;
    } catch (error) {
      loading.querySelector('p').textContent = error.message || 'Unable to load land search.';
    }
  }

  window.addEventListener('pageshow', loadSearchPage);
}
