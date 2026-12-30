// The download is created locally. The server verifies the session before reading both tables.
document.addEventListener('DOMContentLoaded', () => {
  const button = document.getElementById('export-inventory');
  const status = document.getElementById('export-status');
  button.addEventListener('click', async () => {
    if (button.disabled || state.role !== 'admin' || !state.token) return;
    const token = state.token;
    button.disabled = true;
    status.textContent = '재고와 입출고 기록을 불러오는 중입니다…';
    try {
      const { data, error } = await sb.rpc('export_inventory_backup', { p_token: token });
      if (token !== state.token) return;
      if (error?.code === '42501') {
        status.textContent = '관리자로 다시 로그인한 뒤 백업해 주세요.';
        return;
      }
      if (error || data?.format !== 'domom-stock/v1' || !Array.isArray(data.stock) ||
          data.stock.length === 0 || !Array.isArray(data.history)) throw new Error();
      const stamp = new Date(data.exported_at).toISOString().replace(/[-:]/g, '').slice(0, 15);
      const file = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = 'domom-stock-' + stamp + 'Z.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      status.textContent = '재고 ' + data.stock.length + '개 · 입출고 ' + data.history.length +
        '건을 담았습니다. 다운로드 목록에서 파일을 확인하세요.';
    } catch {
      status.textContent = '백업 파일을 만들지 못했습니다. 연결을 확인한 후 다시 시도해 주세요.';
    } finally {
      button.disabled = false;
    }
  });
});
