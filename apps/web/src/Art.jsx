import { short } from './cricket';

export function Brand() {
  return (
    <span className="brand">
      <svg width="38" height="36" viewBox="0 0 42 38" fill="currentColor" aria-hidden="true">
        <path d="M23 3H12L8 8H14L11 11H4L1 16H17L13 20H6L2 25H11A16 16 0 1 0 23 3" />
        <path fill="none" stroke="white" strokeWidth="2.4" d="M11 28Q30 25 33 4" />
        <path
          fill="none"
          stroke="white"
          strokeWidth="1.5"
          strokeDasharray="2 2"
          d="M14 31Q33 28 36 6M12 24Q26 21 29 3"
        />
      </svg>
      <span>
        krik<b>buzz</b>
      </span>
    </span>
  );
}

export function Crest({ team }) {
  const code = short(team);
  return (
    <svg className="crest" viewBox="0 0 110 110" aria-hidden="true">
      {code === 'MI' ? (
        <g>
          <g transform="rotate(-22 55 50)">
            <ellipse
              cx="55"
              cy="49"
              rx="49"
              ry="36"
              fill="#0654af"
              stroke="#ffc252"
              strokeWidth="3"
            />
            {Array.from({ length: 10 }, (_, i) => (
              <path
                key={i}
                transform={'translate(55 49) scale(1 .73) rotate(' + 36 * i + ')'}
                d="M-11 -46Q22 -37 8 -9Q14 -31 -11 -46"
                fill={i % 2 ? '#ffbb30' : '#fff0a6'}
              />
            ))}
            <circle cx="55" cy="49" r="23" fill="#0587ea" stroke="#fff3c2" strokeWidth="3" />
            <path d="M33 48Q49 21 77 43Q52 32 33 53M73 53Q59 77 36 57Q60 67 73 53" fill="white" />
            <circle cx="55" cy="49" r="10" fill="#ffb329" stroke="#b75015" strokeWidth="4" />
          </g>
          <path
            d="M3 79L28 57H104L78 94H17L22 78Z"
            fill="#063781"
            stroke="#f5ad30"
            strokeWidth="3"
          />
          <path d="M4 87H52L9 91M100 53H54L110 48" fill="white" />
        </g>
      ) : (
        <g>
          <path
            d="M12 25L55 15L98 25L94 66Q89 89 55 105Q21 89 16 66Z"
            fill="#740e24"
            stroke="#f6ca75"
            strokeWidth="3"
          />
          <path
            d="M19 30L55 21L91 30L87 66Q82 85 55 98Q28 85 23 66Z"
            fill="#cc1930"
            stroke="#ed9747"
            strokeWidth="2"
          />
          <path d="M55 22L91 30L87 66Q82 85 55 98Z" fill="#981128" />
          <path
            d="M28 10L43 20L55 5L67 20L82 10L76 32H34Z"
            stroke="#774418"
            strokeWidth="2"
            fill="#ffd476"
          />
          <path d="M33 37H77M40 41H70" stroke="#ffe69a" strokeWidth="3" />
          <path
            d="M5 47L55 43L105 47L100 78L55 75L10 78Z"
            stroke="#f3b957"
            strokeWidth="2"
            fill="#211c31"
          />
          <path fill="#ffcd67" d="M55 78l3 5h6l-5 4 2 6-6-4-6 4 2-6-5-4h6z" />
        </g>
      )}
      <text
        x="55"
        y={code === 'MI' ? 88 : 70}
        textAnchor="middle"
        fontSize={code === 'MI' ? 43 : 32}
        fontWeight="1000"
        letterSpacing="-2"
        fontStyle="italic"
        stroke="#061c43"
        strokeWidth="3"
        paintOrder="stroke"
        fill={code === 'MI' ? 'white' : '#ffe299'}
      >
        {code}
      </text>
    </svg>
  );
}

export function Jersey({ team }) {
  const blue = short(team) === 'MI';
  return (
    <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true">
      <path
        fill={blue ? '#146cf6' : '#ed3248'}
        d="M11 3L5 5L0 13L6 17L8 14V29H24V14L26 17L32 13L27 5L21 3Q16 8 11 3"
      />
      <path fill={blue ? '#064bca' : '#a91431'} d="M16 6L21 3L27 5L32 13L26 17L24 14V29H16Z" />
      <path
        fill={blue ? '#0e379b' : '#202446'}
        d="M11 3L5 5L0 13L6 17L8 14V11H24V14L26 17L32 13L27 5L21 3Q16 8 11 3"
      />
      <path
        d="M11 3Q16 11 21 3M8 13H24M1 12L7 16M25 16L31 12"
        fill="none"
        stroke="#ffce62"
        strokeWidth="1.5"
      />
      <circle cx="21" cy="9" r="1.6" fill="#ffcf6a" />
    </svg>
  );
}

export function RocketBall() {
  return (
    <svg className="rocket" viewBox="0 0 152 107" aria-hidden="true">
      <defs>
        <radialGradient id="leather" cx=".68" cy=".25" r=".8">
          <stop stopColor="#c3adff" />
          <stop offset=".33" stopColor="#906bff" />
          <stop offset=".72" stopColor="#6238e9" />
          <stop offset=".94" stopColor="#311599" />
          <stop offset="1" stopColor="#8252ff" />
        </radialGradient>
      </defs>
      <g fill="#c6baff" transform="rotate(-27 100 50)">
        <path d="M-15 32H92V76H10L53 64H-3L60 55H-17L47 43Z" />
        <path stroke="#a08bfc" strokeWidth="2" d="M14 26H78M24 82H74" />
        <path d="M-20 51H88V73H40L74 61Z" fill="#9e85ff" />
      </g>
      <circle fill="url(#leather)" cx="105" cy="44" r="35" />
      <g fill="none">
        <path d="M78 22Q79 66 134 63" stroke="#421d9e" strokeWidth="3" />
        <path d="M78 22Q79 66 134 63" stroke="#f4e6ff" strokeWidth="1.5" />
        <path
          d="M81 19Q84 61 136 60M76 26Q77 68 131 67M84 17Q87 58 138 57M74 30Q77 71 128 70"
          stroke="white"
          strokeDasharray="2 2"
        />
      </g>
      <path
        fill="#9070ff"
        d="M47 21l2 7 7 2-7 2-2 7-2-7-7-2 7-2zM127 81l2 5 5 2-5 2-2 5-2-5-5-2 5-2z"
      />
    </svg>
  );
}
