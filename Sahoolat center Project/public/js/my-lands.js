const myLandsShell = document.querySelector('#land-page-shell');

if (myLandsShell) {
  const loading = document.querySelector('#land-page-loading');
  const pageMessage = document.querySelector('#land-page-message');
  const currentContainer = document.querySelector('#current-parcels');
  const pastContainer = document.querySelector('#past-parcels');
  const emptyState = document.querySelector('#my-lands-empty');
  const currentSection = document.querySelector('#current-parcels-section');
  const pastSection = document.querySelector('#past-parcels-section');
  const noCurrentParcels = document.querySelector('#no-current-parcels');

  function showMessage(message) {
    pageMessage.textContent = message;
    pageMessage.hidden = !message;
  }

  async function fetchMyLands() {
    const response = await fetch('/api/lands/my', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (response.status === 401) {
      window.location.replace('/login.html');
      return null;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Unable to load your parcels.');
    return data;
  }

  function formatOwnedArea(sqft) {
    let remaining = Math.round(Number(sqft) * 100) / 100;
    if (!Number.isFinite(remaining) || remaining <= 0) return '0 sq ft';
    const kanal = Math.floor(remaining / 5445);
    remaining = Number((remaining - kanal * 5445).toFixed(2));
    const marla = Math.floor(remaining / 272.25);
    remaining = Number((remaining - marla * 272.25).toFixed(2));
    const units = [];
    if (kanal) units.push(`${kanal} Kanal`);
    if (marla) units.push(`${marla} Marla`);
    if (remaining >= 0.01) units.push(`${remaining.toLocaleString('en-US')} sq ft`);
    return units.join(', ');
  }

  function addParcelDetail(list, label, value) {
    const wrapper = document.createElement('div');
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value === null || value === undefined || value === ''
      ? 'Not available'
      : String(value);
    wrapper.append(term, description);
    list.appendChild(wrapper);
  }

  function createParcelCard(parcel, isCurrent) {
    const card = document.createElement('article');
    const title = document.createElement('h3');
    const details = document.createElement('dl');
    const location = [parcel.moza_name, parcel.tehsil_name, parcel.district_name, parcel.province_name]
      .filter(Boolean).join(' → ');
    const status = document.createElement('p');
    const historyButton = document.createElement('button');
    card.className = 'card land-card';
    title.textContent = `Khasra ${parcel.khasra_no}`;
    details.className = 'land-card-details';
    addParcelDetail(details, 'Location', location);
    addParcelDetail(details, 'Khewat / Khatooni', `${parcel.khewat_no} / ${parcel.khatooni_no}`);
    addParcelDetail(details, 'Area', parcel.formatted_area);
    addParcelDetail(details, 'Share', `${parcel.share_numerator}/${parcel.share_denominator}`);
    addParcelDetail(details, 'Owner', parcel.owner_name);
    addParcelDetail(details, 'Owner CNIC', parcel.owner_cnic);
    if (!isCurrent) {
      addParcelDetail(details, 'Transferred On', parcel.to_date ? String(parcel.to_date).slice(0, 10) : 'Not available');
    }

    status.className = 'land-status-list';
    const statusBadge = document.createElement('span');
    statusBadge.className = `badge ${String(parcel.status).toLowerCase() === 'active' ? 'badge-verified' : 'badge-warning'} land-status-badge`;
    statusBadge.textContent = parcel.status;
    status.appendChild(statusBadge);
    if (Number(parcel.is_mortgaged)) {
      const badge = document.createElement('span');
      badge.className = 'badge badge-warning land-status-badge';
      badge.textContent = 'Mortgaged';
      status.appendChild(badge);
    }
    if (Number(parcel.is_disputed)) {
      const badge = document.createElement('span');
      badge.className = 'badge badge-warning land-status-badge';
      badge.textContent = 'Disputed';
      status.appendChild(badge);
    }

    historyButton.type = 'button';
    historyButton.className = 'btn btn-outline';
    historyButton.textContent = 'View Ownership History';
    historyButton.dataset.historyId = parcel.id;
    card.append(title, details, status);
    if (isCurrent && String(parcel.status).toLowerCase() === 'active') {
      const fardLink = document.createElement('a');
      fardLink.href = `/fard.html?land_id=${encodeURIComponent(parcel.id)}`;
      fardLink.className = 'btn btn-primary';
      fardLink.textContent = 'Get Fard';
      card.appendChild(fardLink);
    }
    card.appendChild(historyButton);
    return card;
  }

  function renderParcels(data) {
    const current = data.current_parcels;
    const past = data.past_parcels;
    const currentArea = current.reduce((sum, parcel) => {
      const fraction = Number(parcel.share_numerator || 0) / Number(parcel.share_denominator || 1);
      return sum + Number(parcel.area_sqft || 0) * fraction;
    }, 0);
    const activeCount = current.filter((parcel) =>
      String(parcel.status).toLowerCase() === 'active'
      && !Number(parcel.is_mortgaged)
      && !Number(parcel.is_disputed)
    ).length;

    document.querySelector('#summary-parcel-count').textContent = current.length;
    document.querySelector('#summary-area').textContent = formatOwnedArea(currentArea);
    document.querySelector('#summary-status').textContent = `${activeCount} active / ${current.length - activeCount} flagged`;
    currentContainer.replaceChildren(...current.map((parcel) => createParcelCard(parcel, true)));
    pastContainer.replaceChildren(...past.map((parcel) => createParcelCard(parcel, false)));

    const noRecords = current.length === 0 && past.length === 0;
    emptyState.hidden = !noRecords;
    currentSection.hidden = noRecords;
    noCurrentParcels.hidden = current.length > 0 || noRecords;
    pastSection.hidden = past.length === 0;
  }

  currentContainer.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-history-id]');
    if (button) window.showOwnershipHistory(button.dataset.historyId, button);
  });
  pastContainer.addEventListener('click', (event) => {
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

  async function loadMyLandsPage() {
    myLandsShell.hidden = true;
    loading.hidden = false;
    loading.querySelector('p').textContent = 'Checking your account...';
    try {
      const user = await window.loadLandPageSession();
      if (!user) return;
      const data = await fetchMyLands();
      if (!data) return;
      renderParcels(data);
      myLandsShell.hidden = false;
      loading.hidden = true;
    } catch (error) {
      loading.querySelector('p').textContent = error.message || 'Unable to load your lands.';
    }
  }

  window.addEventListener('pageshow', loadMyLandsPage);
}
