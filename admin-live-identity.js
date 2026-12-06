(() => {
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
      const name = String(data.displayName || data.email || '—');
      const initials = name.split(/\s+/).filter(Boolean).map(part => part[0]).join('').slice(0, 2).toUpperCase() || '?';
      paint(name, data.role === 'super_admin' ? 'Super Admin' : 'Administrator', initials);
    } catch {
      // The admin shell remains visible, but never invents identity data.
    }
  }, { once: true });
})();
