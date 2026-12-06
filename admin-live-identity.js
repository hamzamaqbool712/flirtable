(() => {
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  // Keep one safe escaping helper available to inline admin actions and legacy
  // modules while the page is being upgraded. It never trusts record content.
  window.adminEsc = window.adminEsc || escapeHtml;
  window.esc = window.esc || window.adminEsc;
  if (!location.pathname.startsWith('/admin')) return;

  const paint = (name, role, initials) => {
    document.querySelectorAll('.admin-sidebar-foot b').forEach(node => { node.textContent = name; });
    document.querySelectorAll('.admin-sidebar-foot small').forEach(node => { node.textContent = role; });
    document.querySelectorAll('.admin-avatar').forEach(node => { node.textContent = initials; });
  };

  document.addEventListener('DOMContentLoaded', async () => {
    paint('—', 'Authenticated administrator', '?');
    try {
      const response = await fetch('/api/admin/auth/me', { credentials: 'include', cache: 'no-store' });
      if (!response.ok) return;
      const payload = await response.json();
      const data = payload.data || {};
      window.__adminIdentity = data;
      const name = String(data.displayName || data.email || '—');
      const initials = name.split(/\s+/).filter(Boolean).map(part => part[0]).join('').slice(0, 2).toUpperCase() || '?';
      paint(name, data.role === 'super_admin' ? 'Super Admin' : 'Administrator', initials);
      // Install after the layered admin scripts finish their boot hooks so the
      // account menu always uses the authenticated identity and real actions.
      setTimeout(() => {
        window.toggleAdminProfile = () => {
          document.querySelector('.admin-profile-pop')?.remove();
          const role = data.role === 'super_admin' ? 'Super Admin' : 'Administrator';
          const nameHtml = escapeHtml(name);
          document.querySelector('.admin-root')?.insertAdjacentHTML('beforeend', `<div class="admin-profile-pop"><b>${nameHtml}</b><small>${role}</small><hr><button onclick="goal3OpenProfile?.()">My profile</button><button onclick="goal3OpenAccount?.()">Account settings</button><button onclick="toggleAdminTheme()">Switch theme</button><button onclick="location.href='/discover'">Visit website</button><button class="admin-signout" onclick="adminSecureLogout?.()">⇥ Sign out</button></div>`);
        };
      }, 100);
    } catch {
      // The admin shell remains visible, but never invents identity data.
    }
  }, { once: true });
})();
