(() => {
  'use strict';

  const TOKEN_KEY = 'ewaste_operator_token';
  const POLL_INTERVAL_MS = 2500;
  const DRIVE_KEEPALIVE_MS = 1000;
  const ARM_DEBOUNCE_MS = 120;
  const ARM_POLL_GUARD_MS = 2500;
  const HOME_ARM = { base: 90, shoulder: 90, elbow: 90, gripper: 45 };
  const CLAW_OPEN_ANGLE = 145;
  const CLAW_CLOSE_ANGLE = 25;

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: null,
    robot: null,
    notifications: [],
    onlineTimeoutMs: 12000,
    activeTab: 'overview',
    notifFilter: 'all',
    pollTimer: null,
    pollInFlight: false,
    activeDriveCmd: null,
    activeDrivePointerId: null,
    activeDriveButton: null,
    driveKeepaliveTimer: null,
    driveDurationTimer: null,
    driveStartedAt: null,
    driveSpeed: 75,
    driveInputMode: 'dpad',
    driveHistory: [],
    joystickDrag: null,
    pressedDriveKeys: new Set(),
    arm: { ...HOME_ARM },
    armViewMode: 'orbit',
    camYaw: -30,
    camPitch: 22,
    armDrag: null,
    armDebounceTimer: null,
    lastArmEditAt: 0,
    lastKnownBinFull: null,
    unreadWarnings: 0,
    seenNotifIds: new Set(),
    initializedNotifIds: false,
  };

  // DOM helper
  const $ = (id) => document.getElementById(id);

  // Elements
  const authView = $('auth-view');
  const dashboardView = $('dashboard-view');
  const authTabLogin = $('auth-tab-login');
  const authTabRegister = $('auth-tab-register');
  const authPanelLogin = $('auth-panel-login');
  const authPanelRegister = $('auth-panel-register');
  const authErrorBanner = $('auth-error-banner');
  const authErrorText = $('auth-error-text');
  const loginForm = $('login-form');
  const registerForm = $('register-form');

  const sidebarPanel = $('sidebar-panel');
  const sidebarBackdrop = $('sidebar-backdrop');
  const sidebarToggleBtn = $('sidebar-toggle-btn');
  const sidebarCloseBtn = $('sidebar-close-btn');
  const dashboardTablist = $('dashboard-tablist');
  const tabButtons = [
    $('tab-overview'),
    $('tab-control'),
    $('tab-arm'),
    $('tab-notifications'),
  ];
  const tabPanels = {
    overview: $('panel-overview'),
    control: $('panel-control'),
    arm: $('panel-arm'),
    notifications: $('panel-notifications'),
  };
  const tabIdToKey = {
    'tab-overview': 'overview',
    'tab-control': 'control',
    'tab-arm': 'arm',
    'tab-notifications': 'notifications',
  };
  const tabTitles = {
    overview: 'Overview',
    control: 'Robot Control',
    arm: 'Arm Control',
    notifications: 'Notifications',
  };

  const armSliders = {
    base: $('slider-base'),
    shoulder: $('slider-shoulder'),
    elbow: $('slider-elbow'),
    gripper: $('slider-gripper'),
  };
  const armOutputs = {
    base: $('val-base'),
    shoulder: $('val-shoulder'),
    elbow: $('val-elbow'),
    gripper: $('val-gripper'),
  };

  // Screen-reader announcement helper (uses ariaNotify when available, live region fallback)
  function announce(message, urgency = 'polite') {
    if (!message) return;
    try {
      if (typeof document.ariaNotify === 'function') {
        document.ariaNotify(message, { priority: urgency === 'assertive' ? 'high' : 'normal' });
        return;
      }
    } catch {
      // Fallback below
    }
    const target =
      urgency === 'assertive' ? $('sr-announcer-assertive') : $('sr-announcer-polite');
    if (!target) return;
    target.textContent = '';
    requestAnimationFrame(() => {
      target.textContent = message;
    });
  }

  // Accessible persistent/auto-pausing toast notifications
  const toastRegion = $('toast-region');
  const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover');

  function showToast(message, variant = 'info', durationMs = 4000) {
    if (!toastRegion || !message) return;
    const toast = document.createElement('div');
    toast.className = `toast-item${variant === 'warning' ? ' is-warning' : ''}`;
    if (supportsPopover) {
      toast.setAttribute('popover', 'manual');
    } else {
      toast.classList.add('is-fallback-open');
    }

    const text = document.createElement('p');
    text.className = 'text-sm leading-snug';
    text.textContent = message;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className =
      'shrink-0 min-w-[32px] min-h-[32px] rounded-md text-xs font-semibold text-slate-200 hover:bg-white/15 px-2';
    closeBtn.setAttribute('aria-label', 'Dismiss message');
    closeBtn.textContent = 'Close';

    toast.append(text, closeBtn);
    toastRegion.appendChild(toast);

    if (supportsPopover) {
      try {
        toast.showPopover();
      } catch {
        toast.classList.add('is-fallback-open');
      }
    }

    announce(message, variant === 'warning' ? 'assertive' : 'polite');

    let timer = null;
    let dismissed = false;

    const dismiss = (returnFocus = false) => {
      if (dismissed) return;
      dismissed = true;
      clearTimeout(timer);
      const wasFocused = toast.contains(document.activeElement);
      const nextToast = toast.nextElementSibling || toast.previousElementSibling;
      if (supportsPopover && toast.isConnected) {
        try {
          toast.hidePopover();
        } catch {
          // ignore
        }
      }
      toast.remove();
      if (returnFocus && wasFocused && nextToast) {
        const nextBtn = nextToast.querySelector('button');
        if (nextBtn) nextBtn.focus();
      }
    };

    const scheduleDismiss = () => {
      clearTimeout(timer);
      if (durationMs > 0) {
        timer = setTimeout(() => {
          if (!toast.contains(document.activeElement)) {
            dismiss(false);
          }
        }, durationMs);
      }
    };

    closeBtn.addEventListener('click', () => dismiss(true));
    toast.addEventListener('focusin', () => clearTimeout(timer));
    toast.addEventListener('focusout', () => scheduleDismiss());
    toast.addEventListener('pointerenter', () => clearTimeout(timer));
    toast.addEventListener('pointerleave', () => scheduleDismiss());

    // Keep stack tidy
    while (toastRegion.children.length > 3) {
      toastRegion.firstElementChild.remove();
    }

    scheduleDismiss();
  }

  // Formatting helpers
  function formatTimeAgo(iso) {
    if (!iso) return 'Never';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return 'Unknown';
    const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (diffSec < 3) return 'Just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function formatTimestamp(iso) {
    if (!iso) return '--';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '--';
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  // API request wrapper
  async function apiFetch(url, options = {}) {
    const headers = {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }

    const res = await fetch(url, {
      ...options,
      headers,
    });

    const isJson = (res.headers.get('content-type') || '').includes('application/json');
    const data = isJson ? await res.json().catch(() => ({})) : {};

    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // =========================================================================
  // Auth View & Accessible Validation
  // =========================================================================
  function setAuthTab(mode) {
    const isLogin = mode === 'login';
    authTabLogin.setAttribute('aria-selected', String(isLogin));
    authTabRegister.setAttribute('aria-selected', String(!isLogin));
    authTabLogin.setAttribute('tabindex', isLogin ? '0' : '-1');
    authTabRegister.setAttribute('tabindex', isLogin ? '-1' : '0');
    authPanelLogin.hidden = !isLogin;
    authPanelRegister.hidden = isLogin;
    hideAuthError();
    document.title = `${isLogin ? 'Sign In' : 'Create Account'} | Smart E-Waste Collector`;
    const desiredPath = isLogin ? '/login' : '/register';
    if (window.location.pathname !== desiredPath) {
      window.history.replaceState({}, '', desiredPath);
    }
  }

  function showAuthError(message) {
    authErrorText.textContent = message;
    authErrorBanner.hidden = false;
  }

  function hideAuthError() {
    authErrorText.textContent = '';
    authErrorBanner.hidden = true;
  }

  function setFieldError(input, errorId, message) {
    const errEl = $(errorId);
    if (!errEl) return;
    if (message) {
      input.setAttribute('aria-invalid', 'true');
      errEl.textContent = message;
      errEl.hidden = false;
    } else {
      input.removeAttribute('aria-invalid');
      errEl.textContent = '';
      errEl.hidden = true;
    }
  }

  function validateField(input) {
    const val = input.value.trim();
    if (input.id === 'register-name') {
      if (!val) return 'Please enter your full name.';
      if (val.length > 80) return 'Name must be 80 characters or fewer.';
      return '';
    }
    if (input.type === 'email') {
      if (!val) return 'Please enter your email address.';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) return 'Please enter a valid email address.';
      return '';
    }
    if (input.id === 'register-password') {
      if (!input.value) return 'Please enter a password.';
      if (input.value.length < 8) return 'Password must be at least 8 characters long.';
      return '';
    }
    if (input.id === 'login-password') {
      if (!input.value) return 'Please enter your password.';
      return '';
    }
    return '';
  }

  function wireFormValidation(form, fieldMap) {
    const dirty = new Set();

    Object.entries(fieldMap).forEach(([inputId, errorId]) => {
      const input = $(inputId);
      if (!input) return;

      input.addEventListener('input', () => {
        dirty.add(inputId);
        // Only clear existing errors during active typing
        if (input.getAttribute('aria-invalid') === 'true') {
          const msg = validateField(input);
          if (!msg) setFieldError(input, errorId, '');
        }
      });

      input.addEventListener('blur', () => {
        if (!dirty.has(inputId)) return;
        setFieldError(input, errorId, validateField(input));
      });
    });

    return () => {
      let firstInvalid = null;
      Object.entries(fieldMap).forEach(([inputId, errorId]) => {
        const input = $(inputId);
        if (!input) return;
        dirty.add(inputId);
        const msg = validateField(input);
        setFieldError(input, errorId, msg);
        if (msg && !firstInvalid) firstInvalid = input;
      });
      if (firstInvalid) {
        firstInvalid.focus();
        return false;
      }
      return true;
    };
  }

  const validateLoginForm = wireFormValidation(loginForm, {
    'login-email': 'login-email-error',
    'login-password': 'login-password-error',
  });
  const validateRegisterForm = wireFormValidation(registerForm, {
    'register-name': 'register-name-error',
    'register-email': 'register-email-error',
    'register-password': 'register-password-error',
  });

  // Password show/hide toggles
  document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = $(btn.getAttribute('data-toggle-password'));
      if (!input) return;
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.setAttribute('aria-pressed', String(!showing));
      btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      btn.textContent = showing ? 'Show' : 'Hide';
    });
  });

  authTabLogin.addEventListener('click', () => setAuthTab('login'));
  authTabRegister.addEventListener('click', () => setAuthTab('register'));
  [authTabLogin, authTabRegister].forEach((tab, idx, arr) => {
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const direction = e.key === 'ArrowRight' ? 1 : -1;
        const nextIndex = (idx + direction + arr.length) % arr.length;
        const next = arr[nextIndex];
        arr.forEach((item) => item.setAttribute('tabindex', item === next ? '0' : '-1'));
        next.focus();
        next.click();
      }
    });
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideAuthError();
    if (!validateLoginForm()) return;

    const submitBtn = $('login-submit');
    submitBtn.disabled = true;
    submitBtn.querySelector('span').textContent = 'Signing in...';

    try {
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: $('login-email').value.trim(),
          password: $('login-password').value,
        }),
      });
      completeAuth(data);
      loginForm.reset();
    } catch (err) {
      showAuthError(err.message);
    } finally {
      submitBtn.disabled = false;
      submitBtn.querySelector('span').textContent = 'Sign in';
    }
  });

  registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideAuthError();
    if (!validateRegisterForm()) return;

    const submitBtn = $('register-submit');
    submitBtn.disabled = true;
    submitBtn.querySelector('span').textContent = 'Creating account...';

    try {
      const data = await apiFetch('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: $('register-name').value.trim(),
          email: $('register-email').value.trim(),
          password: $('register-password').value,
        }),
      });
      completeAuth(data);
      registerForm.reset();
      showToast('Account created. Welcome to Smart E-Waste Collector.');
    } catch (err) {
      showAuthError(err.message);
    } finally {
      submitBtn.disabled = false;
      submitBtn.querySelector('span').textContent = 'Create account';
    }
  });

  function completeAuth(data) {
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem(TOKEN_KEY, state.token);
    enterDashboard();
  }

  function logout(reasonMessage) {
    closeSidebar();
    releaseActiveDrive();
    stopPolling();
    state.token = '';
    state.user = null;
    state.robot = null;
    state.notifications = [];
    state.lastKnownBinFull = null;
    state.unreadWarnings = 0;
    state.seenNotifIds.clear();
    state.initializedNotifIds = false;
    localStorage.removeItem(TOKEN_KEY);

    dashboardView.hidden = true;
    authView.hidden = false;
    setAuthTab('login');
    if (reasonMessage) {
      showAuthError(reasonMessage);
    }
    $('login-email').focus();
  }

  $('logout-btn').addEventListener('click', () => logout(''));

  // =========================================================================
  // Mobile Side Panel Drawer Controls
  // =========================================================================
  function isSidebarOpen() {
    return sidebarPanel && sidebarPanel.classList.contains('translate-x-0');
  }

  function openSidebar() {
    if (!sidebarPanel) return;
    sidebarPanel.classList.remove('-translate-x-full', 'max-lg:invisible');
    sidebarPanel.classList.add('translate-x-0');
    if (sidebarBackdrop) sidebarBackdrop.hidden = false;
    if (sidebarToggleBtn) sidebarToggleBtn.setAttribute('aria-expanded', 'true');
    const selectedTab = tabButtons.find((btn) => btn.getAttribute('aria-selected') === 'true');
    if (selectedTab) selectedTab.focus();
  }

  function closeSidebar({ returnFocus = false } = {}) {
    if (!sidebarPanel) return;
    const wasOpen = isSidebarOpen();
    sidebarPanel.classList.remove('translate-x-0');
    sidebarPanel.classList.add('-translate-x-full', 'max-lg:invisible');
    if (sidebarBackdrop) sidebarBackdrop.hidden = true;
    if (sidebarToggleBtn) sidebarToggleBtn.setAttribute('aria-expanded', 'false');
    if (returnFocus && wasOpen && sidebarToggleBtn) {
      sidebarToggleBtn.focus();
    }
  }

  if (sidebarToggleBtn) {
    sidebarToggleBtn.addEventListener('click', () => {
      if (isSidebarOpen()) closeSidebar({ returnFocus: true });
      else openSidebar();
    });
  }
  if (sidebarCloseBtn) {
    sidebarCloseBtn.addEventListener('click', () => closeSidebar({ returnFocus: true }));
  }
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener('click', () => closeSidebar({ returnFocus: true }));
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isSidebarOpen()) {
      e.preventDefault();
      closeSidebar({ returnFocus: true });
    }
  });

  // =========================================================================
  // Accessible Dashboard Tabs (vertical side panel + fallback roving tabindex)
  // =========================================================================
  function selectTab(key, { moveFocus = false } = {}) {
    if (!tabPanels[key]) return;
    if (state.activeTab === 'control' && key !== 'control') {
      releaseActiveDrive();
    }
    state.activeTab = key;

    for (const btn of tabButtons) {
      const btnKey = tabIdToKey[btn.id];
      const selected = btnKey === key;
      btn.setAttribute('aria-selected', String(selected));
      btn.toggleAttribute('focusgroupstart', selected);
      if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
        btn.setAttribute('tabindex', selected ? '0' : '-1');
      }
      if (selected && moveFocus) {
        btn.focus();
      }
    }

    for (const [panelKey, panelEl] of Object.entries(tabPanels)) {
      const active = panelKey === key;
      if (active) {
        panelEl.hidden = false;
        panelEl.setAttribute('tabindex', '0');
      } else {
        panelEl.hidden = 'until-found';
        panelEl.removeAttribute('tabindex');
      }
    }

    if (key === 'notifications') {
      state.unreadWarnings = 0;
      updateNotificationBadge();
    }

    const sectionTitle = $('topbar-section-title');
    if (sectionTitle) {
      sectionTitle.textContent = tabTitles[key];
    }

    if (!moveFocus && isSidebarOpen()) {
      closeSidebar();
    }

    document.title = `${tabTitles[key]} | Smart E-Waste Collector`;
  }

  for (const btn of tabButtons) {
    const key = tabIdToKey[btn.id];
    btn.addEventListener('click', () => selectTab(key));
  }

  // Sync tab selection when find-in-page reveals a hidden="until-found" panel
  for (const [key, panelEl] of Object.entries(tabPanels)) {
    panelEl.addEventListener('beforematch', () => selectTab(key));
  }

  // Vertical keyboard roving fallback when native focusgroup is unavailable
  if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
    tabButtons.forEach((btn, idx) => {
      btn.setAttribute('tabindex', idx === 0 ? '0' : '-1');
      btn.addEventListener('keydown', (e) => {
        let targetIdx = null;
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
          targetIdx = (idx + 1) % tabButtons.length;
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
          targetIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
        } else if (e.key === 'Home') {
          targetIdx = 0;
        } else if (e.key === 'End') {
          targetIdx = tabButtons.length - 1;
        }
        if (targetIdx !== null) {
          e.preventDefault();
          const targetBtn = tabButtons[targetIdx];
          selectTab(tabIdToKey[targetBtn.id], { moveFocus: true });
        }
      });
    });
  }

  // Quick jump buttons
  $('banner-drive-btn').addEventListener('click', () => selectTab('control', { moveFocus: true }));
  $('overview-view-all-btn').addEventListener('click', () =>
    selectTab('notifications', { moveFocus: true })
  );

  // =========================================================================
  // Dashboard Rendering
  // =========================================================================
  function enterDashboard() {
    if (window.location.pathname === '/login' || window.location.pathname === '/register') {
      window.history.replaceState({}, '', '/');
    }
    authView.hidden = true;
    dashboardView.hidden = false;
    selectTab('overview');
    if (state.user?.name) {
      $('header-user-name').textContent = state.user.name;
    }
    syncAllSliders(state.arm);
    updateDriveSpeed(state.driveSpeed);
    renderDrivePreview(null, null, false);
    renderArmSvg(state.arm, false);
    fetchDashboard();
    startPolling();
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchDashboard();
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.token && !dashboardView.hidden) {
      fetchDashboard();
    } else if (document.visibilityState !== 'visible') {
      releaseActiveDrive();
    }
  });

  function setApiError(message) {
    const banner = $('api-error-banner');
    if (!message) {
      banner.hidden = true;
      $('api-error-text').textContent = '';
    } else {
      $('api-error-text').textContent = message;
      banner.hidden = false;
    }
  }

  async function fetchDashboard() {
    if (!state.token || state.pollInFlight) return;
    state.pollInFlight = true;
    try {
      const data = await apiFetch('/api/dashboard');
      setApiError('');
      state.user = data.user || state.user;
      state.robot = data.robot;
      state.notifications = Array.isArray(data.notifications) ? data.notifications : [];
      state.onlineTimeoutMs = data.onlineTimeoutMs || 12000;

      trackNotificationBadge(state.notifications);
      renderDashboard();
      $('footer-sync-status').textContent = `Last synced ${new Date().toLocaleTimeString()}`;
    } catch (err) {
      if (err.status === 401) {
        logout('Your session has expired. Please sign in again.');
        return;
      }
      setApiError(`Unable to reach server: ${err.message}`);
      $('footer-sync-status').textContent = 'Sync delayed — retrying';
    } finally {
      state.pollInFlight = false;
    }
  }

  function trackNotificationBadge(items) {
    if (!state.initializedNotifIds) {
      items.forEach((item) => state.seenNotifIds.add(item.id));
      state.initializedNotifIds = true;
      return;
    }
    let addedWarnings = 0;
    for (const item of items) {
      if (!state.seenNotifIds.has(item.id)) {
        state.seenNotifIds.add(item.id);
        if (item.type === 'warning') addedWarnings += 1;
      }
    }
    if (addedWarnings > 0 && state.activeTab !== 'notifications') {
      state.unreadWarnings += addedWarnings;
      updateNotificationBadge();
    }
  }

  function updateNotificationBadge() {
    const badge = $('notifications-badge');
    if (state.unreadWarnings > 0) {
      badge.textContent = String(state.unreadWarnings);
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  function renderDashboard() {
    const r = state.robot;
    if (!r) return;

    if (state.user?.name) {
      $('header-user-name').textContent = state.user.name;
    }
    $('header-device-id').textContent = r.deviceId;
    $('overview-device-id').textContent = r.deviceId;
    $('overview-timeout-label').textContent = `${Math.round(state.onlineTimeoutMs / 1000)}s`;

    // Online / Offline indicators
    const statusPill = $('header-status-pill');
    const statusDot = $('header-status-dot');
    const statusText = $('header-status-text');
    const sidebarStatusText = $('sidebar-status-text');
    const cardOnline = $('card-online-value');
    const controlLink = $('control-link-readout');

    if (r.online) {
      statusPill.className =
        'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border bg-emerald-50 text-emerald-800 border-emerald-300 shrink-0';
      statusDot.className = 'w-2 h-2 rounded-full bg-emerald-600';
      statusText.textContent = 'ONLINE';
      if (sidebarStatusText) {
        sidebarStatusText.textContent = 'ONLINE';
        sidebarStatusText.className = 'font-bold text-emerald-700';
      }
      cardOnline.textContent = 'ONLINE';
      cardOnline.className = 'text-2xl font-bold tracking-tight text-emerald-700';
      controlLink.textContent = 'ONLINE';
      controlLink.className = 'font-semibold text-emerald-700';
    } else {
      statusPill.className =
        'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border bg-slate-100 text-slate-700 border-slate-300 shrink-0';
      statusDot.className = 'w-2 h-2 rounded-full bg-slate-500';
      statusText.textContent = 'OFFLINE';
      if (sidebarStatusText) {
        sidebarStatusText.textContent = 'OFFLINE';
        sidebarStatusText.className = 'font-bold text-slate-700';
      }
      cardOnline.textContent = 'OFFLINE';
      cardOnline.className = 'text-2xl font-bold tracking-tight text-slate-700';
      controlLink.textContent = 'OFFLINE';
      controlLink.className = 'font-semibold text-slate-700';
    }

    $('card-last-seen').textContent = r.lastSeen
      ? `${formatTimeAgo(r.lastSeen)} (${formatTimestamp(r.lastSeen)})`
      : 'Waiting for first signal';
    const sidebarLastSeen = $('sidebar-last-seen');
    if (sidebarLastSeen) {
      sidebarLastSeen.textContent = r.lastSeen ? formatTimeAgo(r.lastSeen) : 'Never';
    }
    $('overview-last-timestamp').textContent = r.lastSeen ? formatTimestamp(r.lastSeen) : '--';

    // Operating Mode
    const isAuto = r.mode === 'auto';
    $('card-mode-value').textContent = isAuto ? 'AUTOMATIC' : 'MANUAL';
    $('card-mode-value').className = isAuto
      ? 'text-2xl font-bold tracking-tight text-brand-700'
      : 'text-2xl font-bold tracking-tight text-slate-900';
    $('card-mode-hint').textContent = isAuto
      ? 'Running ultrasonic pickup demo'
      : 'Operator has drive control';
    const headerModePill = $('header-mode-pill');
    if (headerModePill) {
      headerModePill.textContent = isAuto ? 'AUTO' : 'MANUAL';
      headerModePill.className = isAuto
        ? 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold border bg-brand-50 text-brand-800 border-brand-600/40'
        : 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold border bg-slate-100 text-slate-800 border-slate-300';
    }

    // Mode toggle buttons across Overview & Robot Control
    document.querySelectorAll('[data-mode-btn]').forEach((btn) => {
      const targetMode = btn.getAttribute('data-mode-btn');
      const isSelected = targetMode === r.mode;
      btn.setAttribute('aria-pressed', String(isSelected));
      if (targetMode === 'auto') {
        btn.disabled = Boolean(r.binFull);
      } else {
        btn.disabled = false;
      }

      if (isSelected) {
        btn.className =
          targetMode === 'auto'
            ? 'min-h-[48px] rounded-xl border-2 border-brand-700 bg-brand-700 text-white font-semibold text-sm px-4 flex items-center justify-between transition-colors disabled:opacity-50 disabled:cursor-not-allowed'
            : 'min-h-[48px] rounded-xl border-2 border-slate-900 bg-slate-900 text-white font-semibold text-sm px-4 flex items-center justify-between transition-colors';
      } else {
        btn.className =
          'min-h-[48px] rounded-xl border-2 border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold text-sm px-4 flex items-center justify-between transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
      }
      if (btn.closest('#panel-overview')) {
        btn.classList.add('justify-center');
        btn.classList.remove('justify-between');
      }
    });

    // Manual Mode Guard on directional drive pad
    const guardEl = $('manual-mode-guard');
    const guardTitleEl = $('manual-mode-guard-title');
    const guardMessageEl = $('manual-mode-guard-message');
    const guardSwitchBtn = $('guard-switch-manual-btn');
    const driveLocked = isAuto || !r.online;
    guardEl.hidden = !driveLocked;
    if (guardTitleEl) {
      guardTitleEl.textContent = isAuto ? 'Manual Mode Guard Active' : 'Robot Link Offline';
    }
    if (guardMessageEl) {
      guardMessageEl.textContent = isAuto
        ? 'Directional drive controls are disabled while Automatic mode is running. Emergency Stop remains active.'
        : 'Directional drive controls are disabled until the ESP32 reconnects. Emergency Stop remains active.';
    }
    if (guardSwitchBtn) {
      guardSwitchBtn.hidden = !isAuto;
    }
    document.querySelectorAll('[data-drive]').forEach((btn) => {
      btn.disabled = driveLocked;
    });
    if (driveLocked && state.activeDriveCmd) {
      releaseActiveDrive();
    }

    // Ultrasonic Distance
    const dist = r.distanceCm;
    const distText = typeof dist === 'number' ? `${dist.toFixed(1)} cm` : '-- cm';
    $('card-distance-value').textContent = distText;
    $('control-distance-readout').textContent = distText;
    const headerDistancePill = $('header-distance-pill');
    if (headerDistancePill) {
      headerDistancePill.textContent = distText;
    }
    const barPct =
      typeof dist === 'number' ? Math.max(4, Math.min(100, Math.round((dist / 100) * 100))) : 0;
    const distBar = $('card-distance-bar');
    distBar.style.width = `${barPct}%`;
    distBar.className =
      typeof dist === 'number' && dist <= 15
        ? 'h-full rounded-full bg-amber-600 transition-all duration-200'
        : 'h-full rounded-full bg-brand-700 transition-all duration-200';

    // Waste Container Full / Not Full (FR-06)
    const binFull = Boolean(r.binFull);
    $('bin-full-banner').hidden = !binFull;
    $('overview-auto-lock-note').hidden = !binFull;
    $('control-auto-lock-note').hidden = !binFull;

    const cardBin = $('card-bin-value');
    const controlBin = $('control-bin-readout');
    const headerBinPill = $('header-bin-pill');
    if (binFull) {
      cardBin.textContent = 'FULL';
      cardBin.className = 'text-2xl font-bold tracking-tight text-red-700';
      $('card-bin-hint').textContent = 'Empty container to re-enable Auto';
      controlBin.textContent = 'FULL';
      controlBin.className = 'font-semibold text-red-700';
      if (headerBinPill) {
        headerBinPill.textContent = 'FULL';
        headerBinPill.className =
          'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold border bg-red-50 text-red-800 border-red-400';
      }
    } else {
      cardBin.textContent = 'NOT FULL';
      cardBin.className = 'text-2xl font-bold tracking-tight text-emerald-700';
      $('card-bin-hint').textContent = 'IR level sensor clear';
      controlBin.textContent = 'NOT FULL';
      controlBin.className = 'font-semibold text-emerald-700';
      if (headerBinPill) {
        headerBinPill.textContent = 'NOT FULL';
        headerBinPill.className =
          'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold border bg-emerald-50 text-emerald-800 border-emerald-300';
      }
    }

    if (state.lastKnownBinFull === false && binFull) {
      announce(
        'Alert: Waste container is full. Robot switched to manual mode and stopped.',
        'assertive'
      );
    } else if (state.lastKnownBinFull === true && !binFull) {
      showToast('Waste container cleared. Automatic mode is available again.');
    }
    state.lastKnownBinFull = binFull;

    // Last Command
    if (r.lastCommand) {
      $('overview-last-cmd').textContent = String(r.lastCommand.type || 'stop').toUpperCase();
      $('overview-last-cmd-id').textContent = r.lastCommand.id || '--';
    }

    // Arm sync (skip overwriting while operator is actively dragging sliders)
    if (r.arm && Date.now() - state.lastArmEditAt > ARM_POLL_GUARD_MS) {
      state.arm = {
        base: r.arm.base,
        shoulder: r.arm.shoulder,
        elbow: r.arm.elbow,
        gripper: r.arm.gripper,
      };
      syncAllSliders(state.arm);
    }
    const joystickPad = $('joystick-pad');
    if (joystickPad) {
      const joystickLocked = isAuto || !r.online;
      joystickPad.classList.toggle('is-disabled', joystickLocked);
      joystickPad.setAttribute('aria-disabled', String(joystickLocked));
    }
    renderDrivePreview(state.activeDriveCmd, dist, binFull);
    renderArmSvg(state.arm, binFull);

    // Notifications lists
    renderNotificationsList(
      $('overview-notifications-list'),
      $('overview-notifications-empty'),
      state.notifications.slice(0, 5)
    );
    const filtered =
      state.notifFilter === 'all'
        ? state.notifications
        : state.notifications.filter((n) => n.type === state.notifFilter);
    renderNotificationsList($('notifications-list'), $('notifications-empty'), filtered);
  }

  function renderNotificationsList(listEl, emptyEl, items) {
    listEl.textContent = '';
    if (!items.length) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;

    const frag = document.createDocumentFragment();
    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'px-4 py-3.5 sm:px-5 flex items-start gap-3';

      const isWarning = item.type === 'warning';
      const badge = document.createElement('span');
      badge.className = isWarning
        ? 'mt-0.5 inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold uppercase tracking-wide bg-red-100 text-red-900 border border-red-300 shrink-0'
        : 'mt-0.5 inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold uppercase tracking-wide bg-brand-50 text-brand-900 border border-brand-100 shrink-0';
      badge.textContent = isWarning ? 'Warning' : 'Update';

      const body = document.createElement('div');
      body.className = 'min-w-0 flex-1';

      const msg = document.createElement('p');
      msg.className = 'text-sm text-slate-900 font-medium leading-snug';
      msg.textContent = item.message || '';

      const meta = document.createElement('p');
      meta.className = 'text-xs text-slate-500 mt-1 tabular-nums';
      meta.textContent = `${formatTimestamp(item.createdAt)} · ${formatTimeAgo(item.createdAt)}`;

      body.append(msg, meta);
      li.append(badge, body);
      frag.appendChild(li);
    }
    listEl.appendChild(frag);
  }

  document.querySelectorAll('input[name="notif-filter"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      state.notifFilter = radio.value;
      if (state.robot) renderDashboard();
    });
  });

  // =========================================================================
  // Commands API helper
  // =========================================================================
  async function sendCommand(payload, { toastOnSuccess = '', silent = false } = {}) {
    try {
      const data = await apiFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (data.robot) {
        state.robot = data.robot;
        renderDashboard();
      }
      if (toastOnSuccess) {
        showToast(toastOnSuccess);
      }
      return data;
    } catch (err) {
      if (err.status === 401) {
        logout('Your session has expired. Please sign in again.');
        return null;
      }
      if (!silent) {
        showToast(err.message, 'warning');
      }
      return null;
    }
  }

  // Mode buttons
  document.querySelectorAll('[data-mode-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetMode = btn.getAttribute('data-mode-btn');
      if (targetMode === 'auto' && state.robot?.binFull) {
        showToast('Cannot enable automatic mode while the waste container is full.', 'warning');
        return;
      }
      sendCommand(
        { type: 'mode', mode: targetMode },
        { toastOnSuccess: `Switched to ${targetMode.toUpperCase()} mode.` }
      );
    });
  });

  $('guard-switch-manual-btn').addEventListener('click', () => {
    sendCommand({ type: 'mode', mode: 'manual' }, { toastOnSuccess: 'Switched to MANUAL mode.' });
  });

  // =========================================================================
  // Manual Drive Control (D-Pad + Virtual Joystick + Throttle + Live Preview)
  // =========================================================================
  function updateDriveReadout(label, active) {
    const el = $('control-drive-state');
    el.textContent = label;
    el.className = active
      ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wide bg-brand-700 text-white border border-brand-800'
      : 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wide bg-slate-100 text-slate-700 border border-slate-300';
  }

  function recordDriveHistory(type, detail = '') {
    const timeStr = new Date().toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    state.driveHistory.unshift({
      type: type.toUpperCase(),
      detail,
      time: timeStr,
      isStop: type === 'stop' || type === 'e-stop',
    });
    if (state.driveHistory.length > 5) state.driveHistory.length = 5;

    const listEl = $('drive-history-list');
    const emptyEl = $('drive-history-empty');
    if (!listEl || !emptyEl) return;
    listEl.textContent = '';
    emptyEl.hidden = state.driveHistory.length > 0;

    const frag = document.createDocumentFragment();
    for (const entry of state.driveHistory) {
      const li = document.createElement('li');
      li.className =
        'flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border ' +
        (entry.isStop
          ? 'bg-red-50/70 border-red-200 text-red-900'
          : 'bg-brand-50/60 border-brand-100 text-brand-900');

      const left = document.createElement('span');
      left.className = 'font-bold font-mono';
      left.textContent = entry.detail ? `${entry.type} · ${entry.detail}` : entry.type;

      const right = document.createElement('span');
      right.className = 'font-mono text-[11px] opacity-75 tabular-nums';
      right.textContent = entry.time;

      li.append(left, right);
      frag.appendChild(li);
    }
    listEl.appendChild(frag);
  }

  function renderDrivePreview(activeDir, distanceCm, binFull) {
    const wheelStates = {
      forward: { fl: 1, fr: 1, rl: 1, rr: 1, vec: [120, 126, 120, 76, '120,64 111,82 129,82'] },
      backward: { fl: -1, fr: -1, rl: -1, rr: -1, vec: [120, 126, 120, 176, '120,188 111,170 129,170'] },
      left: { fl: -1, fr: 1, rl: -1, rr: 1, vec: [120, 120, 76, 120, '64,120 82,111 82,129'] },
      right: { fl: 1, fr: -1, rl: 1, rr: -1, vec: [120, 120, 164, 120, '176,120 158,111 158,129'] },
    };
    const cfg = wheelStates[activeDir] || null;
    for (const w of ['fl', 'fr', 'rl', 'rr']) {
      const txtEl = $(`wheel-${w}-dir`);
      if (!txtEl) continue;
      const dir = cfg ? cfg[w] : 0;
      if (dir > 0) {
        txtEl.textContent = '\u25b2';
        txtEl.setAttribute('fill', '#047857');
      } else if (dir < 0) {
        txtEl.textContent = '\u25bc';
        txtEl.setAttribute('fill', '#b45309');
      } else {
        txtEl.textContent = '\u2022';
        txtEl.setAttribute('fill', '#94a3b8');
      }
    }

    const vecGroup = $('drive-vector-arrow');
    if (vecGroup) {
      if (cfg) {
        const [x1, y1, x2, y2, head] = cfg.vec;
        $('drive-vector-line').setAttribute('x1', String(x1));
        $('drive-vector-line').setAttribute('y1', String(y1));
        $('drive-vector-line').setAttribute('x2', String(x2));
        $('drive-vector-line').setAttribute('y2', String(y2));
        $('drive-vector-head').setAttribute('points', head);
        vecGroup.setAttribute('opacity', '0.92');
      } else {
        vecGroup.setAttribute('opacity', '0');
      }
    }

    // Ultrasonic radar arc color
    const radarArc = $('radar-arc-fill');
    const radarTxt = $('radar-distance-text');
    if (radarArc && radarTxt) {
      if (typeof distanceCm === 'number') {
        radarTxt.textContent = `${distanceCm.toFixed(1)} cm`;
        const isCrit = distanceCm <= 15;
        const isWarn = !isCrit && distanceCm <= 30;
        const strokeColor = isCrit ? '#dc2626' : isWarn ? '#d97706' : '#0f766e';
        radarArc.setAttribute('stroke', strokeColor);
        radarArc.setAttribute('fill', strokeColor);
        radarTxt.setAttribute('fill', strokeColor);
      } else {
        radarTxt.textContent = '-- cm';
        radarArc.setAttribute('stroke', '#94a3b8');
        radarArc.setAttribute('fill', '#94a3b8');
        radarTxt.setAttribute('fill', '#64748b');
      }
    }

    const binRect = $('drive-preview-bin');
    const binTxt = $('drive-preview-bin-txt');
    if (binRect && binTxt) {
      if (binFull) {
        binRect.setAttribute('fill', '#dc2626');
        binRect.setAttribute('fill-opacity', '0.55');
        binRect.setAttribute('stroke', '#ef4444');
        binTxt.textContent = 'BIN FULL';
      } else {
        binRect.setAttribute('fill', '#10b981');
        binRect.setAttribute('fill-opacity', '0.28');
        binRect.setAttribute('stroke', '#64748b');
        binTxt.textContent = 'BIN OK';
      }
    }
  }

  function updateDriveSpeed(value) {
    const clamped = Math.min(100, Math.max(30, Math.round(Number(value) || 75)));
    state.driveSpeed = clamped;
    const slider = $('drive-speed-slider');
    if (slider) {
      slider.value = String(clamped);
      slider.style.setProperty('--attr-min', '30');
      slider.style.setProperty('--attr-max', '100');
      slider.style.setProperty('--control-value', String(clamped));
      slider.setAttribute('aria-valuetext', `${clamped} percent speed`);
    }
    if ($('drive-speed-output')) $('drive-speed-output').textContent = `${clamped}%`;
    if ($('control-speed-badge')) $('control-speed-badge').textContent = `${clamped}%`;
    if ($('drive-pwm-readout')) {
      $('drive-pwm-readout').textContent = `PWM: ${Math.round((clamped / 100) * 255)} / 255`;
    }
    document.querySelectorAll('[data-speed-preset]').forEach((btn) => {
      const preset = Number(btn.getAttribute('data-speed-preset'));
      btn.setAttribute('aria-pressed', String(preset === clamped));
    });
  }

  const speedSliderEl = $('drive-speed-slider');
  if (speedSliderEl) {
    speedSliderEl.addEventListener('input', () => updateDriveSpeed(speedSliderEl.value));
    speedSliderEl.addEventListener('change', () => {
      updateDriveSpeed(speedSliderEl.value);
      if (state.activeDriveCmd && state.robot?.mode === 'manual') {
        sendCommand({ type: state.activeDriveCmd, speed: state.driveSpeed }, { silent: true });
      }
    });
  }
  document.querySelectorAll('[data-speed-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateDriveSpeed(btn.getAttribute('data-speed-preset'));
      if (state.activeDriveCmd && state.robot?.mode === 'manual') {
        sendCommand({ type: state.activeDriveCmd, speed: state.driveSpeed }, { silent: true });
      }
    });
  });

  function setDriveInputMode(mode) {
    releaseActiveDrive();
    state.driveInputMode = mode === 'joystick' ? 'joystick' : 'dpad';
    const isJoystick = state.driveInputMode === 'joystick';
    const dpadPanel = $('drive-dpad-panel');
    const joyPanel = $('drive-joystick-panel');
    if (dpadPanel) dpadPanel.hidden = isJoystick;
    if (joyPanel) joyPanel.hidden = !isJoystick;
    document.querySelectorAll('[data-drive-input]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.getAttribute('data-drive-input') === state.driveInputMode));
    });
  }
  document.querySelectorAll('[data-drive-input]').forEach((btn) => {
    btn.addEventListener('click', () => setDriveInputMode(btn.getAttribute('data-drive-input')));
  });

  function resetJoystickVisual() {
    const puck = $('joystick-puck');
    const tether = $('joystick-tether');
    const pad = $('joystick-pad');
    if (puck) puck.style.transform = 'translate(-50%, -50%)';
    if (tether) {
      tether.setAttribute('x2', '116');
      tether.setAttribute('y2', '116');
    }
    if (pad) pad.classList.remove('is-dragging');
  }

  function startHoldTimer() {
    clearInterval(state.driveDurationTimer);
    state.driveStartedAt = Date.now();
    const timerEl = $('control-hold-timer');
    if (timerEl) timerEl.textContent = '0.0s';
    state.driveDurationTimer = setInterval(() => {
      if (!state.driveStartedAt || !timerEl) return;
      const secs = (Date.now() - state.driveStartedAt) / 1000;
      timerEl.textContent = `${secs.toFixed(1)}s`;
    }, 100);
  }

  function stopHoldTimer() {
    clearInterval(state.driveDurationTimer);
    state.driveDurationTimer = null;
    state.driveStartedAt = null;
    const timerEl = $('control-hold-timer');
    if (timerEl) timerEl.textContent = '0.0s';
  }

  function startDrive(direction, btn = null, pointerId = null) {
    if (state.robot?.mode === 'auto') {
      showToast('Switch to manual mode before driving manually.', 'warning');
      return;
    }
    if (state.robot?.online === false) {
      showToast('Robot is offline. Reconnect the ESP32 before driving.', 'warning');
      return;
    }
    if (state.activeDriveCmd === direction) return;
    if (state.activeDriveButton) {
      state.activeDriveButton.classList.remove('is-active');
    }
    state.activeDriveCmd = direction;
    state.activeDrivePointerId = pointerId;
    state.activeDriveButton = btn;
    if (btn) btn.classList.add('is-active');
    updateDriveReadout(`Moving: ${direction} · ${state.driveSpeed}%`, true);
    renderDrivePreview(direction, state.robot?.distanceCm ?? null, Boolean(state.robot?.binFull));
    recordDriveHistory(direction, `${state.driveSpeed}%`);
    startHoldTimer();
    sendCommand({ type: direction, speed: state.driveSpeed }, { silent: false });

    // Refresh held drive command so firmware safety timeout (2.5s) does not stop sustained holds
    clearInterval(state.driveKeepaliveTimer);
    state.driveKeepaliveTimer = setInterval(() => {
      if (state.activeDriveCmd === direction && state.robot?.mode === 'manual') {
        sendCommand({ type: direction, speed: state.driveSpeed }, { silent: true });
      }
    }, DRIVE_KEEPALIVE_MS);
  }

  function releaseActiveDrive() {
    clearInterval(state.driveKeepaliveTimer);
    state.driveKeepaliveTimer = null;
    stopHoldTimer();
    resetJoystickVisual();
    state.joystickDrag = null;
    if (!state.activeDriveCmd) return;
    const btn = state.activeDriveButton;
    const pointerId = state.activeDrivePointerId;
    if (btn) {
      btn.classList.remove('is-active');
      if (pointerId !== null && btn.hasPointerCapture?.(pointerId)) {
        try {
          btn.releasePointerCapture(pointerId);
        } catch {
          // ignore
        }
      }
    }
    state.activeDriveCmd = null;
    state.activeDrivePointerId = null;
    state.activeDriveButton = null;
    updateDriveReadout('Idle (Stop)', false);
    renderDrivePreview(null, state.robot?.distanceCm ?? null, Boolean(state.robot?.binFull));
    recordDriveHistory('stop', 'released');
    sendCommand({ type: 'stop' }, { silent: true });
  }

  document.querySelectorAll('[data-drive]').forEach((btn) => {
    const dir = btn.getAttribute('data-drive');

    btn.addEventListener('pointerdown', (e) => {
      if (btn.disabled) return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        // ignore if unsupported
      }
      startDrive(dir, btn, e.pointerId);
    });

    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((evName) => {
      btn.addEventListener(evName, () => {
        if (state.activeDriveButton === btn) {
          releaseActiveDrive();
        }
      });
    });

    // Keyboard activation on individual D-pad buttons (hold Enter/Space or click)
    btn.addEventListener('keydown', (e) => {
      if ((e.key === ' ' || e.key === 'Enter') && !e.repeat && !btn.disabled) {
        e.preventDefault();
        startDrive(dir, btn, null);
      }
    });
    btn.addEventListener('keyup', (e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        releaseActiveDrive();
      }
    });
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  // Virtual Joystick Pointer Handling
  const joystickPadEl = $('joystick-pad');
  const joystickPuckEl = $('joystick-puck');
  const joystickTetherEl = $('joystick-tether');
  if (joystickPadEl && joystickPuckEl && joystickTetherEl) {
    const MAX_RADIUS = 74;
    const DEADZONE = 22;

    const handleJoystickMove = (clientX, clientY) => {
      const rect = joystickPadEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      let dx = clientX - cx;
      let dy = clientY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > MAX_RADIUS) {
        dx = (dx / dist) * MAX_RADIUS;
        dy = (dy / dist) * MAX_RADIUS;
      }
      joystickPuckEl.style.transform = `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${dy.toFixed(1)}px))`;
      joystickTetherEl.setAttribute('x2', (116 + dx).toFixed(1));
      joystickTetherEl.setAttribute('y2', (116 + dy).toFixed(1));

      if (dist < DEADZONE) {
        if (state.activeDriveCmd) {
          const prevDrag = state.joystickDrag;
          state.activeDriveCmd = null;
          clearInterval(state.driveKeepaliveTimer);
          state.driveKeepaliveTimer = null;
          stopHoldTimer();
          updateDriveReadout('Deadzone (Stop)', false);
          renderDrivePreview(null, state.robot?.distanceCm ?? null, Boolean(state.robot?.binFull));
          recordDriveHistory('stop', 'center');
          sendCommand({ type: 'stop' }, { silent: true });
          state.joystickDrag = prevDrag;
        }
        return;
      }

      const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
      let dir = 'left';
      if (angleDeg >= -45 && angleDeg <= 45) dir = 'right';
      else if (angleDeg > -135 && angleDeg < -45) dir = 'forward';
      else if (angleDeg > 45 && angleDeg < 135) dir = 'backward';

      if (state.activeDriveCmd !== dir) {
        startDrive(dir, null, state.joystickDrag?.pointerId ?? null);
      }
    };

    joystickPadEl.addEventListener('pointerdown', (e) => {
      if (state.robot?.mode === 'auto') {
        showToast('Switch to manual mode before driving manually.', 'warning');
        return;
      }
      if (state.robot?.online === false) {
        showToast('Robot is offline. Reconnect the ESP32 before driving.', 'warning');
        return;
      }
      if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      try {
        joystickPadEl.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      state.joystickDrag = { pointerId: e.pointerId };
      joystickPadEl.classList.add('is-dragging');
      handleJoystickMove(e.clientX, e.clientY);
    });

    joystickPadEl.addEventListener('pointermove', (e) => {
      if (!state.joystickDrag || e.pointerId !== state.joystickDrag.pointerId) return;
      handleJoystickMove(e.clientX, e.clientY);
    });

    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((evName) => {
      joystickPadEl.addEventListener(evName, () => {
        if (state.joystickDrag) {
          releaseActiveDrive();
        }
      });
    });
    joystickPadEl.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // Global stop safety triggers
  window.addEventListener('blur', () => releaseActiveDrive());

  const triggerEmergencyStop = () => {
    clearInterval(state.driveKeepaliveTimer);
    state.driveKeepaliveTimer = null;
    state.pressedDriveKeys.clear();
    stopHoldTimer();
    resetJoystickVisual();
    state.joystickDrag = null;
    if (state.activeDriveButton) {
      state.activeDriveButton.classList.remove('is-active');
    }
    state.activeDriveCmd = null;
    state.activeDrivePointerId = null;
    state.activeDriveButton = null;
    updateDriveReadout('Emergency Stop', false);
    renderDrivePreview(null, state.robot?.distanceCm ?? null, Boolean(state.robot?.binFull));
    recordDriveHistory('e-stop', 'emergency');
    sendCommand(
      { type: 'stop', emergency: true },
      { toastOnSuccess: 'Emergency STOP command sent.' }
    );
  };

  const triggerStop = () => {
    clearInterval(state.driveKeepaliveTimer);
    state.driveKeepaliveTimer = null;
    state.pressedDriveKeys.clear();
    stopHoldTimer();
    resetJoystickVisual();
    state.joystickDrag = null;
    if (state.activeDriveButton) {
      state.activeDriveButton.classList.remove('is-active');
    }
    state.activeDriveCmd = null;
    state.activeDrivePointerId = null;
    state.activeDriveButton = null;
    updateDriveReadout('Idle (Stop)', false);
    renderDrivePreview(null, state.robot?.distanceCm ?? null, Boolean(state.robot?.binFull));
    recordDriveHistory('stop', 'command');
    sendCommand({ type: 'stop' }, { silent: true });
  };

  $('emergency-stop-btn').addEventListener('click', triggerEmergencyStop);
  $('center-stop-btn').addEventListener('click', triggerStop);
  if ($('header-stop-btn')) {
    $('header-stop-btn').addEventListener('click', triggerEmergencyStop);
  }

  // Keyboard shortcuts when Robot Control tab is active
  const keyToDirection = {
    ArrowUp: 'forward',
    KeyW: 'forward',
    ArrowDown: 'backward',
    KeyS: 'backward',
    ArrowLeft: 'left',
    KeyA: 'left',
    ArrowRight: 'right',
    KeyD: 'right',
  };

  document.addEventListener('keydown', (e) => {
    if (dashboardView.hidden || state.activeTab !== 'control') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (document.activeElement?.hasAttribute('data-drive')) return;

    if (e.code === 'Escape' && !e.repeat) {
      if (isSidebarOpen()) return;
      triggerEmergencyStop();
      return;
    }

    if (e.code === 'Space' && !e.repeat && tag !== 'BUTTON') {
      e.preventDefault();
      triggerEmergencyStop();
      return;
    }

    const dir = keyToDirection[e.code];
    if (dir && !e.repeat) {
      e.preventDefault();
      state.pressedDriveKeys.add(e.code);
      const matchingBtn = document.querySelector(`[data-drive="${dir}"]`);
      startDrive(dir, matchingBtn, null);
    }
  });

  document.addEventListener('keyup', (e) => {
    const dir = keyToDirection[e.code];
    if (!dir) return;
    state.pressedDriveKeys.delete(e.code);
    if (state.activeDriveCmd !== dir) return;

    let fallbackDir = null;
    for (const code of Array.from(state.pressedDriveKeys).reverse()) {
      if (keyToDirection[code]) {
        fallbackDir = keyToDirection[code];
        break;
      }
    }
    if (fallbackDir) {
      const matchingBtn = document.querySelector(`[data-drive="${fallbackDir}"]`);
      startDrive(fallbackDir, matchingBtn, null);
    } else {
      releaseActiveDrive();
    }
  });

  window.addEventListener('pagehide', triggerStop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) triggerStop();
  });

  // =========================================================================
  // 4-DOF Robotic Arm Sliders & Live SVG Forward Kinematics (FR-05)
  // =========================================================================
  function syncSliderVisual(slider) {
    slider.style.setProperty('--attr-min', slider.min || 0);
    slider.style.setProperty('--attr-max', slider.max || 180);
    slider.style.setProperty('--control-value', slider.value);
    slider.setAttribute('aria-valuetext', `${slider.value} degrees`);
  }

  function syncAllSliders(arm) {
    for (const joint of ['base', 'shoulder', 'elbow', 'gripper']) {
      const val = Math.round(Math.min(180, Math.max(0, Number(arm[joint]) || 0)));
      armSliders[joint].value = String(val);
      armOutputs[joint].textContent = `${val}\u00b0`;
      syncSliderVisual(armSliders[joint]);
    }
  }

  // =========================================================================
  // 3D Multi-View SVG Robotic Arm Renderer (Orbit, Front, Right, Left, Back, Top, Quad)
  // =========================================================================
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ARM_VIEW_PRESETS = {
    orbit: { yaw: -30, pitch: 22, persp: true, label: '3D ORBIT' },
    front: { yaw: 0, pitch: 0, persp: false, label: 'FRONT VIEW (0°)' },
    right: { yaw: 90, pitch: 0, persp: false, label: 'RIGHT SIDE (90°)' },
    left: { yaw: -90, pitch: 0, persp: false, label: 'LEFT SIDE (-90°)' },
    back: { yaw: 180, pitch: 0, persp: false, label: 'BACK VIEW (180°)' },
    top: { yaw: 0, pitch: 90, persp: false, label: 'TOP-DOWN VIEW' },
  };

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  function makeProjector(cam) {
    const yaw = (cam.yaw * Math.PI) / 180;
    const pitch = (cam.pitch * Math.PI) / 180;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const dist = 540;
    const isExactTop = cam.topOrtho === true;

    return (pt) => {
      if (isExactTop) {
        // Orthographic CAD top-down: Left=-X, Front=+Z (UP on screen), Right=+X, Bin=-Z (DOWN)
        return {
          x: cam.cx + pt.x * cam.zoom,
          y: cam.cy - pt.z * cam.zoom,
          z: pt.y,
          scale: cam.zoom,
        };
      }
      // Rotate world point around Y axis (orbit yaw), then around X axis (elevation pitch)
      const x1 = pt.x * cosY - pt.z * sinY;
      const z1 = pt.x * sinY + pt.z * cosY;
      const y1 = pt.y;
      const y2 = y1 * cosP - z1 * sinP;
      const z2 = y1 * sinP + z1 * cosP;
      const persp = cam.persp ? dist / Math.max(180, dist - z2) : 1;
      return {
        x: cam.cx + x1 * cam.zoom * persp,
        y: cam.cy - y2 * cam.zoom * persp,
        z: z2,
        scale: cam.zoom * persp,
      };
    };
  }

  function avgZ(pts) {
    return pts.reduce((acc, p) => acc + p.z, 0) / pts.length;
  }

  function computeArmWorld(arm) {
    const base = Number(arm.base);
    const shoulder = Number(arm.shoulder);
    const elbow = Number(arm.elbow);
    const gripper = Number(arm.gripper);

    // Base yaw: 0° = Left (-X), 90° = Front (+Z), 180° = Right (+X)
    const yaw = ((base - 90) * Math.PI) / 180;
    const dir = { x: Math.sin(yaw), y: 0, z: Math.cos(yaw) };
    const side = { x: Math.cos(yaw), y: 0, z: -Math.sin(yaw) };

    const L1 = 76;
    const L2 = 66;
    const t1 = ((shoulder - 90) * Math.PI) / 180;
    const r1 = L1 * Math.sin(t1);
    const y1 = L1 * Math.cos(t1);

    const t2 = t1 + ((elbow - 90) * Math.PI) / 180;
    const r2 = r1 + L2 * Math.sin(t2);
    const y2 = y1 + L2 * Math.cos(t2);

    const shoulderPt = { x: 0, y: 0, z: 0 };
    const elbowPt = { x: r1 * dir.x, y: y1, z: r1 * dir.z };
    const wristPt = { x: r2 * dir.x, y: y2, z: r2 * dir.z };
    const fwdW = { x: Math.sin(t2) * dir.x, y: Math.cos(t2), z: Math.sin(t2) * dir.z };

    return { base, shoulder, elbow, gripper, yaw, dir, side, shoulderPt, elbowPt, wristPt, fwdW };
  }

  function renderRobotSceneInto(targetGroup, arm, binFull, cam, showDetails = true) {
    const proj = makeProjector(cam);
    const k = computeArmWorld(arm);
    const groundY = -56;
    const ops = [];
    const add = (z, node) => ops.push({ z, node });

    const addPoly = (pts3, attrs) => {
      const ps = pts3.map(proj);
      add(
        avgZ(ps),
        svgEl('polygon', {
          points: ps.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '),
          'stroke-linejoin': 'round',
          ...attrs,
        })
      );
    };

    const addSeg = (a, b, stroke, widthWorld, extra = {}) => {
      const pa = proj(a);
      const pb = proj(b);
      const sw = Math.max(1, widthWorld * ((pa.scale + pb.scale) / 2));
      add(
        (pa.z + pb.z) / 2,
        svgEl('line', {
          x1: pa.x.toFixed(1),
          y1: pa.y.toFixed(1),
          x2: pb.x.toFixed(1),
          y2: pb.y.toFixed(1),
          stroke,
          'stroke-width': sw.toFixed(1),
          'stroke-linecap': 'round',
          ...extra,
        })
      );
    };

    const addJointDot = (pt, radiusWorld, fill, stroke = '#f8fafc', strokeW = 1.5) => {
      const p = proj(pt);
      add(
        p.z + 0.5,
        svgEl('circle', {
          cx: p.x.toFixed(1),
          cy: p.y.toFixed(1),
          r: Math.max(2, radiusWorld * p.scale).toFixed(1),
          fill,
          stroke,
          'stroke-width': strokeW,
        })
      );
    };

    const addBox = (x0, x1, y0, y1, z0, z1, colors, extra = {}) => {
      const p000 = { x: x0, y: y0, z: z0 };
      const p100 = { x: x1, y: y0, z: z0 };
      const p110 = { x: x1, y: y1, z: z0 };
      const p010 = { x: x0, y: y1, z: z0 };
      const p001 = { x: x0, y: y0, z: z1 };
      const p101 = { x: x1, y: y0, z: z1 };
      const p111 = { x: x1, y: y1, z: z1 };
      const p011 = { x: x0, y: y1, z: z1 };
      const stroke = colors.stroke || '#334155';
      const sw = colors.strokeWidth ?? 1;
      addPoly([p000, p100, p101, p001], { fill: colors.bottom || '#1e293b', stroke, 'stroke-width': sw, ...extra });
      addPoly([p000, p100, p110, p010], { fill: colors.back || '#334155', stroke, 'stroke-width': sw, ...extra });
      addPoly([p001, p101, p111, p011], { fill: colors.front || '#475569', stroke, 'stroke-width': sw, ...extra });
      addPoly([p000, p001, p011, p010], { fill: colors.left || '#3f4f63', stroke, 'stroke-width': sw, ...extra });
      addPoly([p100, p101, p111, p110], { fill: colors.right || '#334155', stroke, 'stroke-width': sw, ...extra });
      addPoly([p010, p110, p111, p011], { fill: colors.top || '#64748b', stroke, 'stroke-width': sw, ...extra });
    };

    const addWheel = (wx, wy, wz, radius, width) => {
      const steps = 12;
      const xIn = wx < 0 ? wx + width / 2 : wx - width / 2;
      const xOut = wx < 0 ? wx - width / 2 : wx + width / 2;
      const ringIn = [];
      const ringOut = [];
      for (let i = 0; i < steps; i += 1) {
        const a = (i / steps) * Math.PI * 2;
        const py = wy + radius * Math.sin(a);
        const pz = wz + radius * Math.cos(a);
        ringIn.push({ x: xIn, y: py, z: pz });
        ringOut.push({ x: xOut, y: py, z: pz });
      }
      // Tire tread bands
      for (let i = 0; i < steps; i += 1) {
        const next = (i + 1) % steps;
        addPoly([ringIn[i], ringIn[next], ringOut[next], ringOut[i]], {
          fill: i % 2 === 0 ? '#0f172a' : '#1e293b',
          stroke: '#0f172a',
          'stroke-width': 0.6,
        });
      }
      // Side walls + hubcap
      addPoly(ringIn, { fill: '#1e293b', stroke: '#475569', 'stroke-width': 0.8 });
      addPoly(ringOut, { fill: '#0f172a', stroke: '#475569', 'stroke-width': 0.9 });
      const hub = [];
      for (let i = 0; i < 8; i += 1) {
        const a = (i / 8) * Math.PI * 2;
        hub.push({ x: xOut, y: wy + radius * 0.42 * Math.sin(a), z: wz + radius * 0.42 * Math.cos(a) });
      }
      addPoly(hub, { fill: '#cbd5e1', stroke: '#64748b', 'stroke-width': 0.6 });
    };

    // 1. Floor grid & 180° base sweep arc (drawn behind everything)
    const floorLayer = svgEl('g');
    const gridLimit = showDetails ? 160 : 120;
    const gridStep = showDetails ? 40 : 60;
    for (let g = -gridLimit; g <= gridLimit; g += gridStep) {
      const a = proj({ x: g, y: groundY, z: -gridLimit });
      const b = proj({ x: g, y: groundY, z: gridLimit });
      floorLayer.appendChild(
        svgEl('line', {
          x1: a.x.toFixed(1),
          y1: a.y.toFixed(1),
          x2: b.x.toFixed(1),
          y2: b.y.toFixed(1),
          stroke: g === 0 ? '#94a3b8' : '#cbd5e1',
          'stroke-width': g === 0 ? '1.1' : '0.8',
          'stroke-opacity': '0.55',
        })
      );
      const c = proj({ x: -gridLimit, y: groundY, z: g });
      const d = proj({ x: gridLimit, y: groundY, z: g });
      floorLayer.appendChild(
        svgEl('line', {
          x1: c.x.toFixed(1),
          y1: c.y.toFixed(1),
          x2: d.x.toFixed(1),
          y2: d.y.toFixed(1),
          stroke: g === 0 ? '#94a3b8' : '#cbd5e1',
          'stroke-width': g === 0 ? '1.1' : '0.8',
          'stroke-opacity': '0.55',
        })
      );
    }

    // 180° base sweep arc on the floor plane
    const arcPts = [];
    for (let deg = 0; deg <= 180; deg += 10) {
      const rad = ((deg - 90) * Math.PI) / 180;
      const p = proj({ x: 112 * Math.sin(rad), y: groundY, z: 112 * Math.cos(rad) });
      arcPts.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
    }
    floorLayer.appendChild(
      svgEl('polyline', {
        points: arcPts.join(' '),
        fill: 'none',
        stroke: '#0f766e',
        'stroke-width': '1.6',
        'stroke-dasharray': '4 4',
        'stroke-opacity': '0.65',
      })
    );

    if (showDetails) {
      const lbl0 = proj({ x: -128, y: groundY, z: 0 });
      const lbl90 = proj({ x: 0, y: groundY, z: 128 });
      const lbl180 = proj({ x: 128, y: groundY, z: 0 });
      const addLabel = (p, txt, fill = '#475569') => {
        const t = svgEl('text', {
          x: p.x.toFixed(1),
          y: p.y.toFixed(1),
          'text-anchor': 'middle',
          'dominant-baseline': 'middle',
          'font-size': '9.5',
          'font-weight': '700',
          fill,
        });
        t.textContent = txt;
        floorLayer.appendChild(t);
      };
      addLabel(lbl0, '0° L');
      addLabel(lbl90, '90° FRONT', '#0f766e');
      addLabel(lbl180, '180° R');
    }
    targetGroup.appendChild(floorLayer);

    // 2. Ground projection shadow of arm & wrist drop line
    const wristFloor = { x: k.wristPt.x, y: groundY, z: k.wristPt.z };
    const pOriginFloor = proj({ x: 0, y: groundY, z: 0 });
    const pWristFloor = proj(wristFloor);
    const pWrist = proj(k.wristPt);
    add(
      -9990,
      svgEl('line', {
        x1: pOriginFloor.x.toFixed(1),
        y1: pOriginFloor.y.toFixed(1),
        x2: pWristFloor.x.toFixed(1),
        y2: pWristFloor.y.toFixed(1),
        stroke: '#0f172a',
        'stroke-opacity': '0.18',
        'stroke-width': (5 * cam.zoom).toFixed(1),
        'stroke-linecap': 'round',
      })
    );
    add(
      -9989,
      svgEl('line', {
        x1: pWrist.x.toFixed(1),
        y1: pWrist.y.toFixed(1),
        x2: pWristFloor.x.toFixed(1),
        y2: pWristFloor.y.toFixed(1),
        stroke: '#0f766e',
        'stroke-opacity': '0.45',
        'stroke-width': '1.2',
        'stroke-dasharray': '3 3',
      })
    );
    add(
      -9988,
      svgEl('circle', {
        cx: pWristFloor.x.toFixed(1),
        cy: pWristFloor.y.toFixed(1),
        r: Math.max(2.5, 4 * pWristFloor.scale).toFixed(1),
        fill: '#0f766e',
        'fill-opacity': '0.45',
      })
    );

    // 3. 4WD Acrylic Chassis + Front Direction Trim
    addBox(-58, 58, -42, -30, -112, 42, {
      top: '#475569',
      front: '#0f766e',
      back: '#1e293b',
      left: '#334155',
      right: '#334155',
      bottom: '#0f172a',
      stroke: '#1e293b',
      strokeWidth: 1,
    });
    // Front bumper indicator bar (teal)
    addBox(-46, 46, -34, -29, 36, 43, {
      top: '#14b8a6',
      front: '#0f766e',
      back: '#0f766e',
      left: '#0d9488',
      right: '#0d9488',
      stroke: '#115e59',
      strokeWidth: 0.7,
    });

    // 4. Four Wheels
    addWheel(-66, -38, 18, 18, 14);
    addWheel(66, -38, 18, 18, 14);
    addWheel(-66, -38, -86, 18, 14);
    addWheel(66, -38, -86, 18, 14);

    // 5. Rear Waste Collection Container (translucent acrylic + dynamic fill)
    const binTopY = 12;
    const fillTopY = binFull ? 6 : -19;
    addBox(
      -34,
      34,
      -29,
      fillTopY,
      -96,
      -46,
      binFull
        ? {
            top: '#ef4444',
            front: '#dc2626',
            back: '#b91c1c',
            left: '#dc2626',
            right: '#b91c1c',
            stroke: '#991b1b',
            strokeWidth: 0.8,
          }
        : {
            top: '#34d399',
            front: '#10b981',
            back: '#059669',
            left: '#10b981',
            right: '#059669',
            stroke: '#047857',
            strokeWidth: 0.8,
          },
      { 'fill-opacity': binFull ? '0.78' : '0.52' }
    );
    addBox(
      -38,
      38,
      -30,
      binTopY,
      -100,
      -42,
      {
        top: 'none',
        front: '#cbd5e1',
        back: '#94a3b8',
        left: '#cbd5e1',
        right: '#94a3b8',
        bottom: '#64748b',
        stroke: binFull ? '#b91c1c' : '#64748b',
        strokeWidth: 1.1,
      },
      { 'fill-opacity': '0.28' }
    );
    // Label on top of bin rim
    const binLabelPt = proj({ x: 0, y: binTopY - 2, z: -71 });
    const binLabel = svgEl('text', {
      x: binLabelPt.x.toFixed(1),
      y: binLabelPt.y.toFixed(1),
      'text-anchor': 'middle',
      'dominant-baseline': 'middle',
      'font-size': showDetails ? '8.5' : '6.5',
      'font-weight': '800',
      fill: binFull ? '#991b1b' : '#334155',
    });
    binLabel.textContent = binFull ? 'FULL' : 'BIN';
    add(binLabelPt.z + 2, binLabel);

    // 6. Rotating Turntable Base & Shoulder U-Bracket
    const makeDisk = (yLevel, radius, sides = 14, offsetAngle = 0) => {
      const pts = [];
      for (let i = 0; i < sides; i += 1) {
        const a = offsetAngle + (i / sides) * Math.PI * 2;
        pts.push({ x: radius * Math.sin(a), y: yLevel, z: radius * Math.cos(a) });
      }
      return pts;
    };

    const baseBot = makeDisk(-30, 30, 14, 0);
    const baseTop = makeDisk(-22, 28, 14, 0);
    for (let i = 0; i < 14; i += 1) {
      const next = (i + 1) % 14;
      addPoly([baseBot[i], baseBot[next], baseTop[next], baseTop[i]], {
        fill: i % 2 === 0 ? '#0f172a' : '#1e293b',
        stroke: '#334155',
        'stroke-width': 0.5,
      });
    }
    addPoly(baseTop, { fill: '#1e293b', stroke: '#475569', 'stroke-width': 0.8 });

    // Spinning upper platter rotated by base yaw
    const spinTop = makeDisk(-18, 25, 12, k.yaw);
    addPoly(spinTop, { fill: '#e2e8f0', stroke: '#0f766e', 'stroke-width': 1.4 });
    // 6 spinning radial spokes
    for (let i = 0; i < 6; i += 1) {
      const a = k.yaw + (i * Math.PI) / 3;
      addSeg(
        { x: 0, y: -17.5, z: 0 },
        { x: 24 * Math.sin(a), y: -17.5, z: 24 * Math.cos(a) },
        i === 0 ? '#0f766e' : '#64748b',
        i === 0 ? 4 : 1.6
      );
    }
    // Front directional pointer nose on turntable rim
    const pointerTip = { x: 31 * k.dir.x, y: -17, z: 31 * k.dir.z };
    const pLeft = {
      x: 20 * k.dir.x - 7 * k.side.x,
      y: -17,
      z: 20 * k.dir.z - 7 * k.side.z,
    };
    const pRight = {
      x: 20 * k.dir.x + 7 * k.side.x,
      y: -17,
      z: 20 * k.dir.z + 7 * k.side.z,
    };
    addPoly([pointerTip, pLeft, pRight], {
      fill: '#0f766e',
      stroke: '#ffffff',
      'stroke-width': 0.9,
    });

    // Shoulder U-bracket ears rotating with base yaw
    const earLBot = { x: -11 * k.side.x, y: -18, z: -11 * k.side.z };
    const earLTop = { x: -11 * k.side.x, y: 0, z: -11 * k.side.z };
    const earRBot = { x: 11 * k.side.x, y: -18, z: 11 * k.side.z };
    const earRTop = { x: 11 * k.side.x, y: 0, z: 11 * k.side.z };
    addSeg(earLBot, earLTop, '#334155', 7);
    addSeg(earRBot, earRTop, '#334155', 7);

    // 7. 4-DOF Robotic Arm Links
    addSeg(k.shoulderPt, k.elbowPt, '#0f766e', 13);
    addSeg(k.shoulderPt, k.elbowPt, '#ccfbf1', 3.8);
    addSeg(k.elbowPt, k.wristPt, '#334155', 10.5);
    addSeg(k.elbowPt, k.wristPt, '#e2e8f0', 3);

    // 8. Two-Finger Acrylic Claw opening/closing in 3D space
    const jawSpread = 3.5 + (k.gripper / 180) * 14;
    const tipSpread = 1.5 + (k.gripper / 180) * 10;
    const wristPlateL = {
      x: k.wristPt.x + 4 * k.fwdW.x - (jawSpread * 0.65) * k.side.x,
      y: k.wristPt.y + 4 * k.fwdW.y - (jawSpread * 0.65) * k.side.y,
      z: k.wristPt.z + 4 * k.fwdW.z - (jawSpread * 0.65) * k.side.z,
    };
    const wristPlateR = {
      x: k.wristPt.x + 4 * k.fwdW.x + (jawSpread * 0.65) * k.side.x,
      y: k.wristPt.y + 4 * k.fwdW.y + (jawSpread * 0.65) * k.side.y,
      z: k.wristPt.z + 4 * k.fwdW.z + (jawSpread * 0.65) * k.side.z,
    };
    const jawLMid = {
      x: k.wristPt.x + 15 * k.fwdW.x - jawSpread * k.side.x,
      y: k.wristPt.y + 15 * k.fwdW.y,
      z: k.wristPt.z + 15 * k.fwdW.z - jawSpread * k.side.z,
    };
    const jawLTip = {
      x: k.wristPt.x + 27 * k.fwdW.x - tipSpread * k.side.x,
      y: k.wristPt.y + 27 * k.fwdW.y,
      z: k.wristPt.z + 27 * k.fwdW.z - tipSpread * k.side.z,
    };
    const jawRMid = {
      x: k.wristPt.x + 15 * k.fwdW.x + jawSpread * k.side.x,
      y: k.wristPt.y + 15 * k.fwdW.y,
      z: k.wristPt.z + 15 * k.fwdW.z + jawSpread * k.side.z,
    };
    const jawRTip = {
      x: k.wristPt.x + 27 * k.fwdW.x + tipSpread * k.side.x,
      y: k.wristPt.y + 27 * k.fwdW.y,
      z: k.wristPt.z + 27 * k.fwdW.z + tipSpread * k.side.z,
    };

    addSeg(wristPlateL, wristPlateR, '#0f172a', 7);
    addSeg(wristPlateL, jawLMid, '#0f766e', 4.5);
    addSeg(jawLMid, jawLTip, '#134e4a', 4);
    addSeg(wristPlateR, jawRMid, '#0f766e', 4.5);
    addSeg(jawRMid, jawRTip, '#134e4a', 4);

    // Joint hubs
    addJointDot(k.shoulderPt, 8.5, '#0f172a', '#f8fafc', 1.8);
    addJointDot(k.elbowPt, 7, '#0f172a', '#f8fafc', 1.6);
    addJointDot(k.wristPt, 5, '#0f766e', '#f8fafc', 1.4);

    // Painter's sort back-to-front and mount into SVG group
    ops.sort((a, b) => a.z - b.z);
    for (const op of ops) {
      targetGroup.appendChild(op.node);
    }

    return k;
  }

  function appendAxisGizmo(parent, cam, x, y) {
    const proj = makeProjector({ ...cam, cx: x, cy: y, zoom: 1, persp: false });
    const origin = proj({ x: 0, y: 0, z: 0 });
    const axes = [
      { pt: { x: 24, y: 0, z: 0 }, color: '#dc2626', label: 'X' },
      { pt: { x: 0, y: 24, z: 0 }, color: '#059669', label: 'Y' },
      { pt: { x: 0, y: 0, z: 24 }, color: '#0284c7', label: 'Z' },
    ];
    const g = svgEl('g');
    g.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: 30,
        fill: '#ffffff',
        'fill-opacity': '0.88',
        stroke: '#cbd5e1',
      })
    );
    axes
      .map((axis) => ({ axis, p: proj(axis.pt) }))
      .sort((a, b) => a.p.z - b.p.z)
      .forEach(({ axis, p }) => {
        g.appendChild(
          svgEl('line', {
            x1: origin.x.toFixed(1),
            y1: origin.y.toFixed(1),
            x2: p.x.toFixed(1),
            y2: p.y.toFixed(1),
            stroke: axis.color,
            'stroke-width': '2',
            'stroke-linecap': 'round',
          })
        );
        const dx = p.x - origin.x;
        const dy = p.y - origin.y;
        const len = Math.hypot(dx, dy) || 1;
        const lx = p.x + (dx / len) * 7;
        const ly = p.y + (dy / len) * 7;
        const txt = svgEl('text', {
          x: lx.toFixed(1),
          y: ly.toFixed(1),
          'text-anchor': 'middle',
          'dominant-baseline': 'middle',
          'font-size': '8.5',
          'font-weight': '800',
          fill: axis.color,
        });
        txt.textContent = axis.label;
        g.appendChild(txt);
      });
    parent.appendChild(g);
  }

  function renderArmSvg(arm, binFull) {
    const svg = $('arm-svg');
    const scene = $('arm-svg-scene');
    if (!svg || !scene) return;
    scene.textContent = '';

    const mode = state.armViewMode;
    const isQuad = mode === 'quad';
    svg.setAttribute('viewBox', isQuad ? '0 0 560 410' : '0 0 560 390');
    svg.classList.toggle('is-orbitable', !isQuad);
    svg.classList.toggle('cursor-grab', !isQuad);

    let k;
    if (isQuad) {
      const cells = [
        { x: 10, y: 10, w: 265, h: 190, label: 'FRONT (0°)', yaw: 0, pitch: 0, topOrtho: false },
        { x: 285, y: 10, w: 265, h: 190, label: 'RIGHT SIDE (90°)', yaw: 90, pitch: 0, topOrtho: false },
        { x: 10, y: 210, w: 265, h: 190, label: 'BACK (180°)', yaw: 180, pitch: 0, topOrtho: false },
        { x: 285, y: 210, w: 265, h: 190, label: 'TOP-DOWN', yaw: 0, pitch: 90, topOrtho: true },
      ];
      const defs = svgEl('defs');
      cells.forEach((cell, idx) => {
        const clip = svgEl('clipPath', { id: `arm-quad-clip-${idx}` });
        clip.appendChild(svgEl('rect', { x: cell.x, y: cell.y, width: cell.w, height: cell.h, rx: 10 }));
        defs.appendChild(clip);
      });
      scene.appendChild(defs);

      cells.forEach((cell, idx) => {
        scene.appendChild(
          svgEl('rect', {
            x: cell.x,
            y: cell.y,
            width: cell.w,
            height: cell.h,
            rx: 10,
            fill: '#f8fafc',
            stroke: '#cbd5e1',
            'stroke-width': '1.2',
          })
        );
        const vp = svgEl('g', { 'clip-path': `url(#arm-quad-clip-${idx})` });
        k = renderRobotSceneInto(
          vp,
          arm,
          binFull,
          {
            yaw: cell.yaw,
            pitch: cell.pitch,
            topOrtho: cell.topOrtho,
            persp: false,
            cx: cell.x + cell.w / 2,
            cy: cell.topOrtho ? cell.y + cell.h / 2 + 8 : cell.y + cell.h / 2 + 28,
            zoom: cell.topOrtho ? 0.62 : 0.62,
          },
          false
        );
        const badge = svgEl('rect', {
          x: cell.x + 8,
          y: cell.y + 8,
          width: cell.label.length * 6.4 + 14,
          height: 20,
          rx: 6,
          fill: '#0f172a',
          'fill-opacity': '0.84',
        });
        const txt = svgEl('text', {
          x: cell.x + 15,
          y: cell.y + 21.5,
          'font-size': '9.5',
          'font-weight': '700',
          fill: '#ffffff',
        });
        txt.textContent = cell.label;
        vp.append(badge, txt);
        scene.appendChild(vp);
      });
    } else {
      const preset = ARM_VIEW_PRESETS[mode] || ARM_VIEW_PRESETS.orbit;
      const cam = {
        yaw: mode === 'orbit' ? state.camYaw : preset.yaw,
        pitch: mode === 'orbit' ? state.camPitch : preset.pitch,
        topOrtho: mode === 'top',
        persp: mode === 'orbit',
        cx: 280,
        cy: mode === 'top' ? 202 : 244,
        zoom: mode === 'top' ? 1.15 : 1.18,
      };
      k = renderRobotSceneInto(scene, arm, binFull, cam, true);
      appendAxisGizmo(scene, cam, 514, 46);

      const statusTxt =
        mode === 'orbit'
          ? `3D ORBIT · Yaw ${Math.round(cam.yaw)}° · Pitch ${Math.round(cam.pitch)}°`
          : preset.label;
      const pillW = Math.max(120, statusTxt.length * 6.4 + 20);
      scene.appendChild(
        svgEl('rect', {
          x: 14,
          y: 14,
          width: pillW,
          height: 24,
          rx: 12,
          fill: '#0f172a',
          'fill-opacity': '0.86',
        })
      );
      const pillLbl = svgEl('text', {
        x: 24,
        y: 29.5,
        'font-size': '10',
        'font-weight': '700',
        fill: '#f8fafc',
      });
      pillLbl.textContent = statusTxt;
      scene.appendChild(pillLbl);
    }

    // Update header readout & accessible SVG label
    const rx = Math.round(k.wristPt.x);
    const ry = Math.round(k.wristPt.y);
    const rz = Math.round(k.wristPt.z);
    $('arm-end-effector').textContent = `Base ${k.base}\u00b0 · X ${rx} · Y ${ry} · Z ${rz}`;
    svg.setAttribute(
      'aria-label',
      `4-DOF robotic arm (${mode} view) at base ${k.base}, shoulder ${k.shoulder}, elbow ${k.elbow}, gripper ${k.gripper} degrees`
    );
  }

  function setArmViewMode(nextMode) {
    state.armViewMode = nextMode;
    if (ARM_VIEW_PRESETS[nextMode] && nextMode !== 'orbit') {
      state.camYaw = ARM_VIEW_PRESETS[nextMode].yaw;
      state.camPitch = ARM_VIEW_PRESETS[nextMode].pitch;
    }
    document.querySelectorAll('[data-arm-view]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.getAttribute('data-arm-view') === nextMode));
    });
    const hint = $('arm-view-hint');
    if (hint) {
      hint.textContent =
        nextMode === 'quad'
          ? 'Showing Front, Right Side, Back, and Top-Down views simultaneously.'
          : 'Drag on the viewport to rotate 360° around all sides, or choose All 4 Views to see every side together.';
    }
    renderArmSvg(state.arm, Boolean(state.robot?.binFull));
  }

  document.querySelectorAll('[data-arm-view]').forEach((btn) => {
    btn.addEventListener('click', () => setArmViewMode(btn.getAttribute('data-arm-view')));
  });

  if ($('arm-view-reset-btn')) {
    $('arm-view-reset-btn').addEventListener('click', () => {
      state.camYaw = -30;
      state.camPitch = 22;
      setArmViewMode('orbit');
    });
  }

  // Interactive 360° drag-to-orbit on SVG viewport
  const armSvgEl = $('arm-svg');
  if (armSvgEl) {
    armSvgEl.addEventListener('pointerdown', (e) => {
      if (state.armViewMode === 'quad') return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      try {
        armSvgEl.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (state.armViewMode !== 'orbit') {
        state.armViewMode = 'orbit';
        document.querySelectorAll('[data-arm-view]').forEach((btn) => {
          btn.setAttribute('aria-pressed', String(btn.getAttribute('data-arm-view') === 'orbit'));
        });
      }
      state.armDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startYaw: state.camYaw,
        startPitch: state.camPitch,
      };
    });

    armSvgEl.addEventListener('pointermove', (e) => {
      if (!state.armDrag || e.pointerId !== state.armDrag.pointerId) return;
      const dx = e.clientX - state.armDrag.startX;
      const dy = e.clientY - state.armDrag.startY;
      let nextYaw = (state.armDrag.startYaw + dx * 0.65) % 360;
      if (nextYaw > 180) nextYaw -= 360;
      if (nextYaw < -180) nextYaw += 360;
      state.camYaw = nextYaw;
      state.camPitch = Math.max(-8, Math.min(84, state.armDrag.startPitch + dy * 0.45));
      renderArmSvg(state.arm, Boolean(state.robot?.binFull));
    });

    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((evName) => {
      armSvgEl.addEventListener(evName, () => {
        state.armDrag = null;
      });
    });
  }

  function scheduleArmCommand(immediate = false, toastMsg = '') {
    clearTimeout(state.armDebounceTimer);
    state.lastArmEditAt = Date.now();
    const payload = {
      type: 'arm',
      payload: { ...state.arm },
    };

    if (immediate) {
      sendCommand(payload, { toastOnSuccess: toastMsg });
      return;
    }
    state.armDebounceTimer = setTimeout(() => {
      sendCommand(payload, { silent: false });
    }, ARM_DEBOUNCE_MS);
  }

  for (const joint of ['base', 'shoulder', 'elbow', 'gripper']) {
    const slider = armSliders[joint];
    slider.addEventListener('input', () => {
      const value = Number(slider.value);
      state.arm[joint] = value;
      state.lastArmEditAt = Date.now();
      armOutputs[joint].textContent = `${value}\u00b0`;
      syncSliderVisual(slider);
      renderArmSvg(state.arm, Boolean(state.robot?.binFull));
      scheduleArmCommand(false);
    });

    slider.addEventListener('change', () => {
      scheduleArmCommand(true);
    });
  }

  $('arm-open-claw-btn').addEventListener('click', () => {
    state.arm.gripper = CLAW_OPEN_ANGLE;
    syncAllSliders(state.arm);
    renderArmSvg(state.arm, Boolean(state.robot?.binFull));
    scheduleArmCommand(true, `Claw opened (${CLAW_OPEN_ANGLE}\u00b0).`);
  });

  $('arm-close-claw-btn').addEventListener('click', () => {
    state.arm.gripper = CLAW_CLOSE_ANGLE;
    syncAllSliders(state.arm);
    renderArmSvg(state.arm, Boolean(state.robot?.binFull));
    scheduleArmCommand(true, `Claw closed (${CLAW_CLOSE_ANGLE}\u00b0).`);
  });

  $('arm-home-btn').addEventListener('click', () => {
    state.arm = { ...HOME_ARM };
    syncAllSliders(state.arm);
    renderArmSvg(state.arm, Boolean(state.robot?.binFull));
    scheduleArmCommand(true, 'Arm moved to home position.');
  });

  // =========================================================================
  // Boot
  // =========================================================================
  if (state.token) {
    enterDashboard();
  } else {
    setAuthTab(window.location.pathname === '/register' ? 'register' : 'login');
  }
})();
