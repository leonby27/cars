import { useId } from "react";

// The two payment symbols share a silver face, a yellow acrylic insert and a metal back.
export function PaymentArt({ commission = false }) {
  const id = useId();
  const paint = name => `url(#${id}-${name})`;
  const Plate = commission ? <circle r="49" /> : <rect x="-42" y="-49" width="84" height="98" rx="14" />;

  return <svg className="partner-payment-art" viewBox="0 0 160 152" aria-hidden="true">
    <defs>
      <linearGradient id={`${id}-steel`} x1="0" x2="0.35" y2="1">
        <stop stopColor="#91979f" /><stop offset=".18" stopColor="#e9ebed" />
        <stop offset=".44" stopColor="#9b9fa6" /><stop offset=".7" stopColor="#666d78" />
        <stop offset=".91" stopColor="#c5c8cf" /><stop offset="1" stopColor="#8e949e" />
      </linearGradient>
      <linearGradient id={`${id}-glass`} x1="0" x2=".35" y2="1">
        <stop stopColor="#fff789" /><stop offset=".21" stopColor="#ffdc00" />
        <stop offset=".56" stopColor="#ffc300" /><stop offset=".87" stopColor="#ffed4e" />
        <stop offset="1" stopColor="#e4af00" />
      </linearGradient>
      <linearGradient id={`${id}-face`} x1=".1" x2=".85" y2="1">
        <stop stopColor="#fff" /><stop offset=".62" stopColor="#eef0f3" />
        <stop offset="1" stopColor="#cdd1d7" />
      </linearGradient>
      <linearGradient id={`${id}-red`} x1="0" x2=".2" y2="1">
        <stop stopColor="#ff6055" /><stop offset=".46" stopColor="#fb2529" />
        <stop offset="1" stopColor="#d20f16" />
      </linearGradient>
    </defs>
    <g transform="matrix(.95 .21 -.08 1 77 80)">
      <g className="partner-metal">
        <g transform="translate(21 -16)" fill={paint("steel")} stroke="#a5a9ae">{Plate}</g>
        <g transform="translate(17 -15)" fill={paint("face")} stroke="white">{Plate}</g>
      </g>
      <g transform="translate(6 -7)" fill={paint("glass")} stroke="#f5cb03" strokeWidth="2">{Plate}</g>
      <g transform="translate(2 -6)" stroke="#fff397" fill={paint("glass")}>{Plate}</g>
      <g className="partner-silver">
        <g transform="translate(-8 3)" fill={paint("steel")} stroke="#b7bcc1">{Plate}</g>
        <g transform="translate(-13 5)" fill={paint("face")} stroke="#fff" strokeWidth="1.5">{Plate}</g>
        <g transform="translate(-13 5)">
          {commission ? <>
            <g stroke="#c41b1d" transform="translate(2 -1)" strokeWidth="10" strokeLinecap="round" fill="none">
              <path d="M-17 19 17-19" />
              <circle cx="-16" cy="-15" r="8" /><circle cx="16" cy="15" r="8" />
            </g>
            <g stroke={paint("red")} strokeWidth="10" strokeLinecap="round" fill="none">
              <path d="M-17 19 17-19" />
              <circle cx="-16" cy="-15" r="8" /><circle cx="16" cy="15" r="8" />
            </g>
          </> : <>
            <path fill={paint("red")} d="M-7-21a9 9 0 1 1-18 0 9 9 0 0 1 18 0m-24 23c0-16 30-16 30 0q0 2-3 2h-24q-3 0-3-2" />
            <path stroke={paint("steel")} strokeWidth="6" strokeLinecap="round" d="M8-18h18M8-5h12M-27 17h53M-27 30H6" />
          </>}
        </g>
      </g>
    </g>
  </svg>;
}
