# Christmas market theme (archived 5 Dec 2026)

Retired at Shivam's request on 5 Dec 2026, a month before the planned 6 Jan end of the winter themes. Snowy Santa stays until 6 Jan.

![Christmas market](theme-christmas-market.png)

*Screenshot with sample data: upright by day, sideways by day, sideways at night (Bullion slide).*

## What it was
- A winter theme sitting on top of **Ambient** (`LOOKS.xmarket = 'ambient'`), offered until 6 Jan 2027.
- Warm peach sky by day, plum night sky, fairy lights across the top, a row of market-stall roofs along the bottom (with a little car on news slides), gift box on the gold card, candy-stripe card edges, cream cards.
- It shared the winter machinery with Snowy Santa: body classes `xmas` + `xmarket`, `XM` / `XSNOW`, the `X_*` SVG pieces and the scenery code. Branches written as `XM && !XSNOW` were Christmas market only; they are now dead code and go when the winter code is archived on 6 Jan.

## Bring it back
The last version with it working is commit `48cd2b8` (live v25.18):
`git show 48cd2b8:index.html > /tmp/with-market.html`
Then put back the lines below and add `'xmarket'` to `LOOKS` (inside `XMAS_ON`), `XM`, `fx2On()`, `usAqi()` and the UI check's theme list.

## The lines that were removed (CSS and JS that named it)
```
  body.xsnow #dsheet{--tbOn:#e6f1fb;--tbTx:#0c447c;--tbOff:#b5d4f4} body.xmarket #dsheet{--tbOn:#f5b84a;--tbTx:#3d1606;--tbOff:#f5c4b3}
  body.xmarket .xsun{display:none}
  body.amb.xmarket .card{background-color:rgba(250,238,218,.97)!important;background-image:repeating-linear-gradient(90deg,#A32D2D 0 18px,#FAEEDA 18px 36px)!important;
  body.amb.xmarket .tile:nth-child(even){background-image:repeating-linear-gradient(90deg,#0F6E56 0 14px,#FAEEDA 14px 28px)!important}
  body.amb.xmarket .gold .price{color:#854F0B}
  @media (orientation:portrait){ body.xmarket .app{padding-top:max(26px,env(safe-area-inset-top))} }   /* room for the fairy lights on screens without a notch */
  .xspot .xcar{display:none} body.xmarket.xnews .xspot:not(.drop) .xcar{display:block} body.xmarket.xnews .xspot:not(.drop) .xroof{display:none}
  body.night.xmarket .nightv{background:linear-gradient(180deg,#0d0509 0%,#1a0a12 70%,#2a1220 100%);--fc:#BA7517}
body.xsnow .navbtn, body.xmarket .navbtn{background:rgba(20,28,44,.62)!important;color:#fff!important;border:1.5px solid rgba(255,255,255,.55)!important;box-shadow:0 6px 18px rgba(0,0,0,.3)!important}
body.xsnow .navhint, body.xmarket .navhint{background:rgba(255,255,255,.85);box-shadow:0 0 0 1px rgba(0,0,0,.35)}
if (XMAS_ON) { LOOKS.xsnow = 'ambient'; LOOKS.xmarket = 'ambient'; }
const XM = LOOK === 'xsnow' || LOOK === 'xmarket', XSNOW = LOOK === 'xsnow';
  xmarket: { morning:'linear-gradient(180deg,#faeeda 0%,#fdf6e8 60%,#f5e1c0 100%)', day:'linear-gradient(180deg,#f0997b 0%,#f5c4b3 55%,#faeeda 100%)',
    '<button data-look="xmarket" title="🎄 Christmas market · till 6 Jan" aria-label="Christmas market, till 6 Jan" style="--sw:repeating-linear-gradient(90deg,#a32d2d 0 6px,#faeeda 6px 12px)"></button>'); }
function fx2On() { return ['ambient', 'calm', 'retro', 'anime', 'swiss', 'xsnow', 'xmarket'].includes(LOOK); }   // all themes since v25.15
document.body.classList.toggle('xmas', XM); document.body.classList.toggle('xsnow', XM && XSNOW); document.body.classList.toggle('xmarket', XM && !XSNOW);
function usAqi() { return ['ambient', 'calm', 'retro', 'anime', 'swiss', 'xsnow', 'xmarket'].includes(LOOK); }   // themes on the US scale (all 7 since v25.5; remove one here to put it back on the Indian scale). A hoisted function: the winter scenery asks before this line runs
             evening:'linear-gradient(180deg,#1a0a12 0%,#2a1220 60%,#4a1b2c 100%)' } };
```
