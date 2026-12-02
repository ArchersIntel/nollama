---
name: building-plans
description: How to read building plans and construction drawings in PDF (floor plans, elevations, sections, schedules, title blocks) with pdf_info, pdf_view and pdf_text, and answer questions about them accurately.
---

# Reading building plans

Plans are large sheets (often 24 x 36 in) full of small text. A whole sheet squeezed into one image is only good for seeing the layout. You can't read dimensions or notes at that size, so zoom in.

## Steps

1. **`pdf_info`** on the file. It lists every page with its sheet number and title (for example `A-101 / FIRST FLOOR PLAN`). Use this to pick the right sheet. Sheet prefixes: A = architectural, S = structural, M = mechanical, E = electrical, P = plumbing, C = civil, L = landscape.
2. **`pdf_view`** the page with no region. This is the overview: see where things are (the plan drawing, schedules, notes, the title block, usually bottom right) and which grid cells they are in.
3. **Zoom in.** Call `pdf_view` with a `region`:
   - a cell: `"C3"`
   - a range: `"B2:D4"`
   - a quarter of a cell: `"C3b"` (a b on top, c d below)

   Zoom until the text you need is readable. Things near a red grid line are easy to place in the wrong cell. If a zoom doesn't show what you expected, look at a range around it (`"B2:D4"`) instead of the same cell again. The result says how much detail the image has; below 100 pixels per inch, small text is NOT readable.
4. **Use the exact text.** If the PDF has a text layer, zoomed views list the exact text in view, with positions. Trust that list over your reading of the image. To find something anywhere in the set, use `pdf_text` with a `query`, such as `"D4"`, `"KITCHEN"`, `"SMOKE"` or `"W3|WINDOW"`. Then `pdf_view` the cell it reports.
5. **Schedules and tables** (door, window, equipment, panel schedules): read them with `pdf_table` and the table's title. It gives the exact rows and columns. Use `pdf_table` without a title to list a page's tables.
6. **Counting** tags or symbols with labels (doors D1, diffusers, fixtures): use `pdf_count_tags`, never count by eye.
7. **Scanned sheets** have no text layer, so the tools use OCR (Windows), which can misread characters. Check important numbers in a zoomed `pdf_view`. A table pasted into a drawing as a picture needs `pdf_view` with `ocr: true`.
## Reading the drawings

- **Dimensions** are written as feet and inches: `12'-6"` means 12 feet 6 inches. A dimension belongs to the line between its two tick marks or arrows. "CLR" is clear (inside) distance. "TYP." means typical: it applies to all similar places.
- **Scale** is in the title block or under each drawing title, for example `1/4" = 1'-0"`. Do not measure distances off the image. Use the written dimensions. If a distance has no dimension, say so; do not estimate it.
- **Tags** in circles or hexagons (D1, W3, 101) refer to schedules (door, window, room finish). Find the schedule on the sheet or search for the tag with pdf_text.
- **Room names** usually have the area (SF) or room number under them.
- **Notes** are numbered, and a number in a symbol on the drawing points to its note.
- **Section and detail marks** (a circle split in two, like `3 / A-501`) mean detail 3 on sheet A-501.

## Answering

- Say where you found each fact: sheet and cell, for example "A-101, cell F1 (door schedule)".
- If you need a closer look to answer, zoom in yourself before replying. Don't tell the user you "would need to zoom".
- Never guess a number you could not read. Zoom in further, search the text, or tell the user that part is unreadable.
- For questions covering a whole sheet (for example "list every door"), work cell by cell or use pdf_text on the whole page, then combine the results.
