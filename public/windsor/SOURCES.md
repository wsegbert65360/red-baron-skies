# Windsor, Missouri (ZIP 65360)

- Center: 38.5322401 N, 93.5221545 W, from [USGS GNIS](https://edits.nationalmap.gov/apps/gaz-domestic/public/summary/729832).
- Aerial photography: [USDA NAIP via USGS The National Map](https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer), public domain. Use the ImageryOnly basemap export: it answers with `Access-Control-Allow-Origin: *`, while the `USGSNAIPImagery` ImageServer sends no CORS header and a browser cannot read its pixels.
- Low-altitude photography: Missouri 2023–2024 statewide six-inch orthophotography, distributed by the [Missouri Spatial Data Information Service](https://msdis.missouri.edu/web-services/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The game reprojects, crops, resamples, compresses and blends the imagery.
- Elevation: [USGS 3DEP](https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer), public domain.

All map layers are centered on Windsor, projected north-up in EPSG:3857 with the scale corrected at the center latitude.

| Layer | Footprint | Aerial pixel spacing | Elevation mesh spacing |
| --- | --- | ---: | ---: |
| Region | 64 × 64 km | 16 m | 62.5 m |
| Overview | 16 × 16 km | 4 m | 15.625 m |
| Windsor center | 4 × 4 km | 1 m | 1.953 m |
| Detail tiles | 2 × 2 km each | 0.601 m | Uses the terrain mesh below the tile |
| Low-altitude tiles | 500 × 500 m each | 0.150 m | Uses the terrain mesh below the tile |

The game keeps the offline layers available throughout a flight. NAIP detail tiles cover a square about 4 km across centered on the aircraft. Missouri's six-inch imagery blends in during descent below about 315 m above ground and reaches full strength below 100 m near the aircraft. The 8 km square around Windsor ships with NAIP detail tiles. Downtown Windsor and the grass strip ship with six-inch tiles. The game fetches and caches additional tiles on demand. Until a tile arrives, the surrounding imagery fills in.

**Web near tiles:** the same two 500 m blocks the native build ships (downtown, 2 × 2 tiles, and the block around the grass strip, 3 × 4 tiles) exist in the browser too, but nothing is bundled for them. `web/src/near-tiles.ts` downloads each square when the aircraft comes within 1.4 km of its block, caches the JPEG in IndexedDB, and releases the GPU texture again past 4.2 km, so the ground sharpens as you fly the way the native downloader does. Squares are requested from the Missouri MSDIS six-inch ImageServer first (2048 px per 500 m, 0.24 m/px) and fall back to public-domain NAIP (1024 px, 0.49 m/px) if the state service is unavailable; whichever service answered is tried first for the next square. `VITE_TILE_PROXY`, when set, routes either request through a ToS-aware edge relay. A block only takes over the ground once every square in it has arrived, so a failed download leaves the bundled sheets and streamed overlays in charge.

**Web progressive LOD:** the browser keeps the three bundled JPG/DM sheets, the two near-tile blocks, and streams additional USGS NAIP overlays (~2 km / ~0.5 km) while flying, prioritizing the strip corridor, then under-aircraft, then forward. NAIP requests use a small Bevy-style pixel gutter + UV crop to hide JPEG edge seams. IndexedDB tile cache and session bandwidth soft-caps apply (tighter with Data saver). Missouri MSDIS 15 cm orthophoto is **not** fetched in-browser (ToS / CORS); set `VITE_TILE_PROXY` to a ToS-aware edge proxy before enabling that layer — heavy proxy servers remain deferred.

Elevation files store unsigned little-endian 16-bit decimeters in row order from northwest to southeast. The center uses the public-domain [USGS 1-metre bare-earth DEM for MO_7County_D23](https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/MO_7County_D23/TIFF/USGS_1M_15_x45y427_MO_7County_D23.tif) and blends into the overview over 125 m. The overview blends into the region over 500 m. Rendering and ground collision sample the same elevation grids.

