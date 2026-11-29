async function requestJson(url, options = {}, redirectOnUnauthorized = false) {
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (redirectOnUnauthorized && response.status === 401) {
    window.location.replace('/login.html');
    const error = new Error('Please login first');
    error.status = 401;
    throw error;
  }

  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message || 'Request failed.');
    error.status = response.status;
    error.details = data.errors || {};
    throw error;
  }
  return data;
}

function showMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function showFieldErrors(fields, errors) {
  Object.entries(fields).forEach(([name, errorId]) => {
    const element = document.getElementById(errorId);
    if (element) element.textContent = errors[name] || '';
  });
}

const registerForm = document.querySelector('#register-form');
if (registerForm) {
  const selectedRole = new URLSearchParams(window.location.search).get('role') || 'Citizen';
  if (selectedRole !== 'Citizen') {
    window.location.replace('/');
  }

  const registerMessage = document.querySelector('#register-message');
  const otpSection = document.querySelector('#otp-section');
  const otpForm = document.querySelector('#otp-form');
  const otpMessage = document.querySelector('#otp-message');
  const otpFields = { otp: 'otp-error' };
  const registerFields = {
    full_name: 'full-name-error',
    cnic: 'cnic-error',
    mobile: 'mobile-error',
    email: 'email-error',
    password: 'password-error',
  };
  let registrationCnic = '';

  registerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage(registerMessage, '');
    showFieldErrors(registerFields, {});
    showFieldErrors({ confirmPassword: 'confirm-password-error' }, {});

    const values = new FormData(registerForm);
    const password = values.get('password').toString();
    const confirmPassword = values.get('confirmPassword').toString();
    if (password !== confirmPassword) {
      showFieldErrors({ confirmPassword: 'confirm-password-error' }, {
        confirmPassword: 'Passwords do not match.',
      });
      return;
    }

    try {
      const result = await requestJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          full_name: values.get('fullName'),
          cnic: values.get('cnic'),
          mobile: values.get('mobile'),
          email: values.get('email'),
          password,
        }),
      });
      registrationCnic = values.get('cnic').toString().trim();
      registerForm.hidden = true;
      document.querySelector('#register-title').textContent = 'Verify your account';
      document.querySelector('.auth-intro').textContent = result.message;
      otpSection.hidden = false;
      if (result.demo_otp) {
        const demoBanner = document.querySelector('#demo-otp');
        demoBanner.textContent = `Demo OTP: ${result.demo_otp}`;
        demoBanner.hidden = false;
      }
    } catch (error) {
      showFieldErrors(registerFields, error.details);
      showMessage(registerMessage, error.message);
    }
  });

  otpForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage(otpMessage, '');
    showFieldErrors(otpFields, {});
    const otp = new FormData(otpForm).get('otp').toString().trim();
    if (!/^\d{6}$/.test(otp)) {
      showFieldErrors(otpFields, { otp: 'OTP must be exactly 6 digits.' });
      return;
    }
    try {
      await requestJson('/api/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ cnic: registrationCnic, otp }),
      });
      window.location.assign('/login.html?role=Citizen');
    } catch (error) {
      showMessage(otpMessage, error.message);
    }
  });
}

const loginForm = document.querySelector('#login-form');
if (loginForm) {
  const allowedRoles = ['Citizen', 'Counter Officer', 'Patwari', 'Tehsildar', 'Sub-Registrar', 'Admin'];
  const selectedRole = new URLSearchParams(window.location.search).get('role') || 'Citizen';
  const loginMessage = document.querySelector('#login-message');
  const loginRegisterSwitch = document.querySelector('#login-register-switch');
  if (!allowedRoles.includes(selectedRole)) {
    window.location.replace('/select-role.html');
  } else {
    document.querySelector('#login-intro').textContent = `Log in to your ${selectedRole} account.`;
    loginRegisterSwitch.hidden = selectedRole !== 'Citizen';
  }

  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage(loginMessage, '');
    const values = new FormData(loginForm);
    try {
      await requestJson('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          cnic: values.get('cnic'),
          password: values.get('password'),
          role: selectedRole,
        }),
      });
      window.location.assign('/dashboard.html');
    } catch (error) {
      showMessage(loginMessage, error.message);
    }
  });
}

const roleSelectionForm = document.querySelector('#role-selection-form');
if (roleSelectionForm) {
  const selectedRole = document.querySelector('#selected-role');
  const loginButton = document.querySelector('#role-login');
  const roleNote = document.querySelector('#role-note');

  selectedRole.addEventListener('change', () => {
    loginButton.disabled = !selectedRole.value;
    roleNote.textContent = selectedRole.value
      ? `${selectedRole.value} accounts must be created by an Admin. Continue to log in.`
      : 'Staff and executive accounts must be created by an Admin.';
  });

  loginButton.addEventListener('click', () => {
    if (!selectedRole.value) return;
    window.location.assign(`/login.html?role=${encodeURIComponent(selectedRole.value)}`);
  });
}

window.roleMenus = {
  Citizen: [
    { label: 'Search Land', href: '/search-land.html' },
    { label: 'My Lands', href: '/my-lands.html' },
    { label: 'Buy Fard', href: '/fard.html' },
    { label: 'Applications', href: '#' },
    { label: 'My Smart Card', href: '/smart-card.html' },
  ],
  'Counter Officer': [
    { label: 'Fard Services', href: '/fard.html' },
    { label: 'Applications', href: '#' },
    { label: 'Search Land', href: '/search-land.html' },
    { label: 'Verify Documents', href: '/verify.html' },
    { label: 'Issue Receipts', href: '#' },
    { label: 'Scan Smart Card', href: '/smart-card.html' },
  ],
  Patwari: [
    { label: 'Land Records', href: '#' },
    { label: 'Search Land', href: '/search-land.html' },
    { label: 'Ownership Updates', href: '#' },
    { label: 'Field Reports', href: '#' },
  ],
  Tehsildar: [
    { label: 'Fard Services', href: '/fard.html' },
    { label: 'Review Applications', href: '#' },
    { label: 'Search Land', href: '/search-land.html' },
    { label: 'Land Records', href: '#' },
    { label: 'Officer Reports', href: '#' },
    { label: 'Scan Smart Card', href: '/smart-card.html' },
  ],
  'Sub-Registrar': [
    { label: 'Registration Queue', href: '#' },
    { label: 'Search Land', href: '/search-land.html' },
    { label: 'Registered Deeds', href: '#' },
    { label: 'Applications', href: '#' },
    { label: 'Scan Smart Card', href: '/smart-card.html' },
  ],
  Admin: [
    { label: 'Fard Services', href: '/fard.html' },
    { label: 'User Management', href: '#' },
    { label: 'Search Land', href: '/search-land.html' },
    { label: 'Role Management', href: '#' },
    { label: 'Audit Logs', href: '#' },
    { label: 'Smart Cards', href: '/smart-card.html' },
    { label: 'System Settings', href: '#' },
  ],
};

window.loadLandPageSession = async function loadLandPageSession() {
  const response = await fetch('/api/auth/me', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (response.status === 401) {
    window.location.replace('/login.html');
    return null;
  }

  const data = await response.json();
  if (!response.ok || !data.user) {
    throw new Error(data.message || 'Unable to check your account.');
  }

  const user = data.user;
  document.querySelector('#land-user-name').textContent = user.full_name;
  document.querySelector('#land-user-cnic').textContent = user.cnic;
  document.querySelector('#land-user-role').textContent = user.role;
  document.querySelector('#land-topbar-user').textContent = `${user.full_name} | ${user.cnic}`;

  const linksContainer = document.querySelector('#land-role-links');
  linksContainer.replaceChildren();
  (window.roleMenus[user.role] || []).forEach(({ label, href }) => {
    const link = document.createElement('a');
    link.href = href;
    link.textContent = label;
    if (href === window.location.pathname) link.setAttribute('aria-current', 'page');
    linksContainer.appendChild(link);
  });
  return user;
};

const dashboardHeading = document.querySelector('#dashboard-heading');
if (dashboardHeading) {
  const dashboardShell = document.querySelector('#dashboard-shell');
  const dashboardLoading = document.querySelector('#dashboard-loading');

  async function loadDashboardStats(user) {
    const errorMessage = document.querySelector('#dashboard-stats-error');
    errorMessage.hidden = true;
    try {
      const response = await fetch('/api/lands/stats', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (response.status === 401) {
        window.location.replace('/login.html');
        return false;
      }

      const stats = await response.json();
      if (!response.ok) throw new Error(stats.message || 'Unable to load land statistics.');

      const labels = user.role === 'Citizen'
        ? ['My Parcels', 'Pending Applications', 'Issued Fards']
        : ['Total Parcels', 'Mortgaged / Disputed', 'Active Parcels'];
      const values = user.role === 'Citizen'
        ? [stats.my_parcels, stats.pending_applications, stats.issued_fards]
        : [stats.total_parcels, stats.mortgaged_or_disputed, stats.active_parcels];

      labels.forEach((label, index) => {
        document.querySelector(`#stat-label-${['one', 'two', 'three'][index]}`).textContent = label;
        document.querySelector(`#stat-value-${['one', 'two', 'three'][index]}`).textContent = values[index];
      });
      return true;
    } catch (error) {
      errorMessage.textContent = `Land statistics unavailable: ${error.message}`;
      errorMessage.hidden = false;
      return true;
    }
  }

  async function loadDashboardSession() {
    dashboardShell.hidden = true;
    dashboardLoading.hidden = false;
    dashboardLoading.querySelector('p').textContent = 'Checking your account...';
    try {
      const { user } = await requestJson('/api/auth/me', {
        credentials: 'same-origin',
        cache: 'no-store',
      }, true);
      document.querySelector('#user-name').textContent = user.full_name;
      document.querySelector('#user-cnic').textContent = user.cnic;
      document.querySelector('#user-role').textContent = user.role;
      document.querySelector('#topbar-user').textContent = `${user.full_name} | ${user.cnic}`;
      dashboardHeading.textContent = `Welcome, ${user.full_name}`;
      document.querySelector('#dashboard-user-details').textContent = `CNIC: ${user.cnic} | Role: ${user.role}`;

      const links = window.roleMenus[user.role] || [];
      const container = document.querySelector('#role-links');
      container.replaceChildren();
      links.forEach(({ label, href }) => {
        const link = document.createElement('a');
        link.href = href;
        link.textContent = label;
        container.appendChild(link);
      });
      if (!(await loadDashboardStats(user))) return;
      dashboardShell.hidden = false;
      dashboardLoading.hidden = true;
    } catch (error) {
      if (error.status === 401) return;
      dashboardLoading.querySelector('p').textContent = error.message;
    }
  }

  window.addEventListener('pageshow', loadDashboardSession);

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
      dashboardHeading.textContent = error.message;
    }
  });
}
