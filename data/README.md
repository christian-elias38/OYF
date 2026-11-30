# OYF Locations Data

- `locations.sample.json` is **for development and testing only** (1 region, 1 zone, 1 city_admin, 2 woredas, 2 kebeles).
- **Do NOT use sample data in production.** Replace it with the official OYF-approved gazetteer (covering the initial 6 zones, 8 cities, and their woredas/kebeles) using:
  ```bash
  npm run import:locations -- path/to/oyf-approved-locations.csv
  ```
- Required CSV columns: `code,parent_code,level,name_om,name_en,name_am,status`
- Allowed `level` values: `region`, `zone`, `city_admin`, `woreda`, `kebele`.
