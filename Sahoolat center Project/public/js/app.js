const menuToggle = document.querySelector('#menu-toggle');
const sidebarOverlay = document.querySelector('#sidebar-overlay');
const sidebar = document.querySelector('#dashboard-sidebar');

if (menuToggle && sidebarOverlay && sidebar) {
  const mobileViewport = window.matchMedia('(max-width: 767px)');

  const setSidebarOpen = (isOpen) => {
    const shouldOpen = isOpen && mobileViewport.matches;

    document.body.classList.toggle('sidebar-open', shouldOpen);
    menuToggle.setAttribute('aria-expanded', String(shouldOpen));
    menuToggle.setAttribute('aria-label', shouldOpen ? 'Close dashboard menu' : 'Open dashboard menu');
    sidebar.setAttribute('aria-hidden', String(mobileViewport.matches && !shouldOpen));
    sidebarOverlay.setAttribute('aria-hidden', String(!shouldOpen));
  };

  setSidebarOpen(false);

  menuToggle.addEventListener('click', () => {
    setSidebarOpen(menuToggle.getAttribute('aria-expanded') !== 'true');
  });

  sidebarOverlay.addEventListener('click', () => setSidebarOpen(false));

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      setSidebarOpen(false);
    }
  });

  mobileViewport.addEventListener('change', () => setSidebarOpen(false));
}
