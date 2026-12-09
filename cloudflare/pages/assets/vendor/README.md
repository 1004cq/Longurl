# Vendored frontend dependencies

These files are pinned local copies of the scripts `index.html` used to load
from public CDNs. The page works fully offline of those CDNs now.

| File | Source | Version |
| --- | --- | --- |
| `vue.global.prod.js` | https://unpkg.com/vue@3.5.47/dist/vue.global.prod.js | Vue 3.5.47 |
| `three.min.js` | https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js | Three.js r128 |
| `qrcode.min.js` | https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js | qrcode-generator 1.4.4 |

To upgrade a dependency, download the new file over the old one with the
same filename and update the version in this table. Do not point
`index.html` back at a CDN URL.
