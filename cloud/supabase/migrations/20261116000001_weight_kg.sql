-- Packers typed kg into the "Tons" field (4-16 Nov 2026). The column keeps tons; the form now takes kg.
UPDATE activities SET tons = tons / 1000 WHERE tons > 1000;
