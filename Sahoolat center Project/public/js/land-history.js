(() => {
  const modal = document.querySelector('#history-modal');
  if (!modal) return;

  const modalCard = modal.querySelector('.modal-card');
  const details = document.querySelector('#history-parcel-details');
  const timeline = document.querySelector('#history-timeline');
  const errorMessage = document.querySelector('#history-modal-message');
  let returnFocus = null;

  function addDetail(label, value) {
    const wrapper = document.createElement('div');
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value === null || value === undefined || value === ''
      ? 'Not available'
      : String(value);
    wrapper.append(term, description);
    details.appendChild(wrapper);
  }

  function displayDate(value, isCurrent = false) {
    if (!value) return isCurrent ? 'Present' : 'Not available';
    const date = String(value).slice(0, 10);
    const [year, month, day] = date.split('-');
    return year && month && day ? `${day}/${month}/${year}` : date;
  }

  function renderHistory(data) {
    const parcel = data.parcel;
    const location = [
      parcel.moza_name,
      parcel.tehsil_name,
      parcel.district_name,
      parcel.province_name,
    ].filter(Boolean).join(' → ');
    details.replaceChildren();
    addDetail('Location', location);
    addDetail('Khewat', parcel.khewat_no);
    addDetail('Khatooni', parcel.khatooni_no);
    addDetail('Khasra', parcel.khasra_no);
    addDetail('Area', parcel.formatted_area);
    addDetail('Land Type', parcel.land_type);
    addDetail('Status', parcel.status);
    addDetail('Mortgage', Number(parcel.is_mortgaged) ? 'Yes' : 'No');
    addDetail('Dispute', Number(parcel.is_disputed) ? 'Yes' : 'No');

    timeline.replaceChildren();
    if (!data.ownership_history.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No ownership history is recorded for this parcel.';
      timeline.appendChild(empty);
      return;
    }

    data.ownership_history.forEach((entry) => {
      const item = document.createElement('article');
      const heading = document.createElement('h4');
      const owner = document.createElement('p');
      const cnic = document.createElement('p');
      const dates = document.createElement('p');
      const share = document.createElement('p');
      const remarks = document.createElement('p');
      item.className = `timeline-item${entry.is_current ? ' timeline-current' : ''}`;
      heading.textContent = entry.is_current ? 'Current Owner' : 'Previous Owner';
      owner.textContent = `Owner: ${entry.owner_name}`;
      cnic.textContent = `CNIC: ${entry.owner_cnic}`;
      dates.textContent = `From ${displayDate(entry.from_date)} to ${displayDate(entry.to_date, entry.is_current)}`;
      share.textContent = `Share: ${entry.share_numerator}/${entry.share_denominator}`;
      remarks.textContent = `Remarks: ${entry.remarks || 'None'}`;
      item.append(heading, owner, cnic, dates, share, remarks);
      timeline.appendChild(item);
    });
  }

  function closeModal() {
    modal.hidden = true;
    if (returnFocus && document.contains(returnFocus)) returnFocus.focus();
  }

  document.querySelector('#close-history-modal').addEventListener('click', closeModal);
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.hidden) closeModal();
  });

  window.showOwnershipHistory = async (parcelId, trigger) => {
    const id = Number(parcelId);
    if (!Number.isSafeInteger(id) || id < 1) return;
    returnFocus = trigger || document.activeElement;
    modal.hidden = false;
    modalCard.focus();
    errorMessage.hidden = true;
    errorMessage.textContent = '';
    details.replaceChildren();
    timeline.replaceChildren();
    try {
      const response = await fetch(`/api/lands/${id}/history`, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (response.status === 401) {
        window.location.replace('/login.html');
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to load ownership history.');
      renderHistory(data);
    } catch (error) {
      errorMessage.textContent = error.message || 'Unable to load ownership history.';
      errorMessage.hidden = false;
    }
  };
})();
