const P = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
type IP = { className?: string };
const mk = (paths: React.ReactNode) => function Icon({ className = 'w-[21px] h-[21px]' }: IP) {
  return <svg className={className} viewBox="0 0 24 24" {...P} aria-hidden>{paths}</svg>;
};
export const IcUp = mk(<><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5" /><path d="M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" /></>);
export const IcClock = mk(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>);
export const IcNow = mk(<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z" />);
export const IcX = mk(<path d="M6 6l12 12M18 6 6 18" />);
export const IcFile = mk(<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h4" /></>);
export const IcChat = mk(<path d="M21 12a8 8 0 0 1-11.7 7L4 20l1.1-4.6A8 8 0 1 1 21 12z" />);
export const IcBot = mk(<><rect x="4" y="8" width="16" height="11" rx="3" /><path d="M12 4v4M9 13v1M15 13v1" /></>);
export const IcCal = mk(<><rect x="4" y="5" width="16" height="15" rx="3" /><path d="M4 10h16M9 3v4M15 3v4" /></>);
export const IcRestart = mk(<path d="M20 12a8 8 0 1 1-2.5-5.8M20 4v4h-4" />);
export const IcInfo = mk(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8v.01" /></>);
