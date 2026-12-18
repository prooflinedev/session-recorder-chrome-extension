/**
 * The map esbuild 0.24 wrote for a three-file demo shop bundled with
 * `--bundle --minify --sourcemap`. Its bundle is one line:
 * `(()=>{function n(e,t){…e.coupon.percentOff…}function r(e){let t=n(e,"SAVE10");…}…`
 */
export const DEMO_MAP = {
  version: 3,
  sources: ['../src/cart/Cart.ts', '../src/checkout/CheckoutButton.ts', '../src/main.ts'],
  sourcesContent: ['export function applyCoupon() { /* original source */ }', '', ''],
  mappings:
    'MAGO,SAASA,EAAYC,EAAYC,EAAsB,CAC5D,IAAMC,EAAWF,EAAK,MAAM,OAAO,CAACG,EAAKC,IAASD,EAAMC,EAAK,MAAO,CAAC,EAE/DC,EAAWL,EAAK,OAAQ,WAAa,IAC3C,eAAQ,IAAI,YAAYC,CAAI,EAAE,EACvBC,GAAY,EAAIG,EACzB,CCPO,SAASC,EAAeC,EAAkB,CAC/C,IAAMC,EAAQC,EAAYF,EAAM,QAAQ,EACxC,SAAS,cAAc,QAAQ,EAAG,YAAcC,EAAM,QAAQ,CAAC,CACjE,CAEO,SAASE,GAAsB,CACpC,QAAQ,MAAM,IAAI,MAAM,0CAA0C,CAAC,CACrE,CCPA,IAAMC,EAAO,CAAE,MAAO,CAAC,CAAE,KAAM,MAAO,MAAO,EAAG,EAAG,CAAE,KAAM,MAAO,MAAO,CAAE,CAAC,CAAE,EAC9E,SAAS,cAAc,WAAW,EAAG,iBAAiB,QAAS,IAAMC,EAAeD,CAAI,CAAC,EACzF,SAAS,cAAc,OAAO,EAAG,iBAAiB,QAAS,IAAME,EAAc,CAAC',
  names: [
    'applyCoupon', 'cart', 'code', 'subtotal', 'sum', 'item', 'discount', 'handleCheckout',
    'cart', 'total', 'applyCoupon', 'handleWarning', 'cart', 'handleCheckout', 'handleWarning',
  ],
};
