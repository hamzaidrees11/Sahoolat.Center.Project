const smartCardShell = document.querySelector('#smart-card-shell');

if (smartCardShell) {
  const loadingMessage = document.querySelector('#smart-card-loading');
  const actionMessage = document.querySelector('#smart-card-action-message');
  const cardContent = document.querySelector('#smart-card-content');
  let loadSequence = 0;

  function showActionMessage(message) {
    actionMessage.textContent = message;
    actionMessage.hidden = false;
  }

  function addRoleLinks(user) {
    const linksContainer = document.querySelector('#smart-card-role-links');
    const links = window.roleMenus[user.role] || [];

    linksContainer.replaceChildren();
    links.forEach(({ label, href }) => {
      const link = document.createElement('a');
      link.href = href;
      link.textContent = label;
      if (href === '/smart-card.html') link.setAttribute('aria-current', 'page');
      linksContainer.appendChild(link);
    });
  }

  function renderRoleContent(user) {
    const templateByRole = {
      Citizen: 'citizen-card-template',
      Admin: 'admin-card-template',
      'Counter Officer': 'officer-card-template',
      Tehsildar: 'officer-card-template',
      'Sub-Registrar': 'officer-card-template',
    };
    const templateId = templateByRole[user.role] || 'unauthorized-card-template';
    const template = document.querySelector(`#${templateId}`);
    cardContent.append(document.importNode(template.content, true));

    const buttons = cardContent.querySelectorAll('[data-demo-action]');
    buttons.forEach((button) => {
      button.addEventListener('click', () => showActionMessage(button.dataset.demoAction));
    });

    cardContent.querySelectorAll('[data-demo-form]').forEach((form) => {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const messages = {
          pin: 'PIN setup is a UI demo only; no PIN was saved.',
          issue: 'Card generation is a UI demo only; no card or NFC token was created.',
          officer: 'Verification is a UI demo only; no card access was granted or logged.',
        };
        showActionMessage(messages[form.dataset.demoForm]);
      });
    });

    const freezeToggle = document.querySelector('#freeze-demo-toggle');
    if (freezeToggle) {
      freezeToggle.addEventListener('click', () => {
        const isFrozen = freezeToggle.getAttribute('aria-pressed') !== 'true';
        freezeToggle.setAttribute('aria-pressed', String(isFrozen));
        freezeToggle.textContent = isFrozen ? 'Unfreeze Card' : 'Freeze Card';
        document.querySelector('#freeze-demo-status').textContent =
          `Demo status: ${isFrozen ? 'Frozen' : 'Unfrozen'}`;
        showActionMessage('Freeze status changed in this page demo only; no card status was saved.');
      });
    }

    const manualEntryToggle = document.querySelector('#manual-entry-toggle');
    if (manualEntryToggle) {
      manualEntryToggle.addEventListener('click', () => {
        const manualEntry = document.querySelector('#manual-card-entry');
        const isExpanded = manualEntryToggle.getAttribute('aria-expanded') !== 'true';
        manualEntryToggle.setAttribute('aria-expanded', String(isExpanded));
        manualEntry.hidden = !isExpanded;
      });
    }
  }

  async function loadSmartCard() {
    const currentLoad = ++loadSequence;
    smartCardShell.hidden = true;
    loadingMessage.hidden = false;
    loadingMessage.querySelector('p').textContent = 'Checking your account...';
    try {
      const response = await fetch('/api/auth/me', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (currentLoad !== loadSequence) return;
      if (response.status === 401) {
        window.location.replace('/login.html');
        return;
      }

      const data = await response.json();
      if (!response.ok || !data.user) {
        throw new Error(data.message || 'Unable to load your account.');
      }

      const user = data.user;
      document.querySelector('#smart-card-user-name').textContent = user.full_name;
      document.querySelector('#smart-card-user-cnic').textContent = user.cnic;
      document.querySelector('#smart-card-user-role').textContent = user.role;
      document.querySelector('#smart-card-topbar-user').textContent = `${user.full_name} | ${user.cnic}`;
      cardContent.replaceChildren();
      addRoleLinks(user);
      renderRoleContent(user);
      actionMessage.hidden = true;
      loadingMessage.hidden = true;
      smartCardShell.hidden = false;
    } catch (error) {
      if (currentLoad !== loadSequence) return;
      loadingMessage.querySelector('p').textContent = error.message || 'Unable to check your account. Please try again.';
    }
  }

  window.addEventListener('pageshow', loadSmartCard);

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
      showActionMessage(error.message);
    }
  });
}
