export const SERVICE_LABEL: Record<string, string> = { onsite: 'In person', remote: 'Remote video', on_demand: 'On demand' };
export const STATUS_LABEL: Record<string, string> = {
  requested: 'Requested', offered: 'Finding interpreter', confirmed: 'Confirmed', in_progress: 'In progress',
  completed: 'Completed', timesheet_in: 'Timesheet sent', invoiced: 'Invoiced', paid: 'Paid', cancelled: 'Cancelled', unfilled: 'Not yet covered',
};
export const MODE_LABEL: Record<string, string> = { call: 'Call', meet: 'Meet', read_write: 'Read / Write', tech: 'Tech' };

export function when(b: { starts_at?: string | null; start_date?: string | null; start_time?: string | null }) {
  if (b.starts_at) {
    const d = new Date(b.starts_at);
    return d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  return [b.start_date, b.start_time].filter(Boolean).join(' ');
}

export const mins = (m?: number | null) => {
  if (m == null) return '—';
  const h = Math.floor(m / 60), r = m % 60;
  return h ? `${h}h ${r ? r + 'm' : ''}`.trim() : `${r}m`;
};

/** UK numbers shown the way people write them: +442079460123 → 020 7946 0123. */
export function prettyNumber(n: string) {
  if (!n.startsWith('+44')) return n;
  const d = '0' + n.slice(3);
  return d.startsWith('02') ? `${d.slice(0, 3)} ${d.slice(3, 7)} ${d.slice(7)}` : `${d.slice(0, 5)} ${d.slice(5)}`;
}
