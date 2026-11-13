# MDC10 Activity & Time App

Employees clock in and out and record what they do during the day with a start/stop timer. The record replaces the paper "MDC10 Operation Activity Sheet". Supervisors review and approve each day, and export the data in the same formats as the existing Excel files.

พนักงานลงเวลาเข้า-ออก และกดเลือกกิจกรรมที่ทำ ระบบจะจับเวลาให้อัตโนมัติ (ใช้แทนใบ Activity Sheet กระดาษ) หัวหน้างานตรวจสอบ อนุมัติ และส่งออกข้อมูลเป็นไฟล์ Excel ได้

## Start the app / วิธีเปิดโปรแกรม

You need Python 3, which macOS already includes. There is nothing to install.

```bash
cd "/Users/supavidh/Documents/activity sheet project/app"
python3 server.py
```

The window prints two links, for example:

```
Employees : http://192.168.1.25:8080/
Supervisor: http://192.168.1.25:8080/admin
```

- **Employees / พนักงาน**: open the first link on a phone or tablet connected to the **same Wi-Fi** as this computer. Add it to the home screen for quick access.
- **Supervisor / หัวหน้างาน**: open the second link. The default PIN is **1234**; change `admin_pin` in `config.json` before you start using the app.
- Leave the terminal window open while the app is in use. Press Ctrl+C to stop the app.
- If phones cannot connect, allow incoming connections for Python when macOS asks, or turn this on under System Settings › Network › Firewall.

## Employee screen / หน้าพนักงาน

There is no clock in / clock out. Employees record what they did and when. The day's start and end are taken from the first and last entry, and normal hours / OT are calculated from those.
ไม่ต้องลงเวลาเข้า-ออก ให้บันทึกว่าทำอะไร ช่วงเวลาไหน ระบบจะคำนวณชั่วโมงปกติ / OT จากเวลาแรกและเวลาสุดท้ายที่บันทึก

1. Enter your OP code (e.g. `OP1234`). The phone remembers it next time.
2. Check the **date / วันที่** (today, or up to 7 days back) and the **shift / กะ**.
3. Record each piece of work in 4 simple steps (บันทึกงานทีละขั้น):
   1. **Type of work / ประเภทงาน**: 🏭 Warehouse (WH), 📦 Packing, 🤝 Support Other Site, or ☕ Other (break, admin, training…).
   2. **Activity / กิจกรรม**: only the activities of that type are shown, grouped by TP cost center. Packing includes **Machine cleaning / คลีนเครื่อง**.
   3. **Details / รายละเอียด** (only when needed): **SAN / ABS** for packing, **customer / ลูกค้า**, **site / ไซด์** for Support Other Site, and **ใช้ / ไม่ใช้ E-order**.
   4. **Time & amount / เวลาและจำนวน**: pick the **start hour** and **end hour** from the two drop-downs. Whole hours only, from 00:00 up to 24:00 (midnight).
      - **Trips / จำนวนเที่ยว** for every work activity
      - **Tons / จำนวนตัน** (required) for packing
      - **Pallets / จำนวนพาเลท** (required) for Put away to rack
      - Press **Save / บันทึก**.
   - To fix a mistake, tap an entry in "Work recorded" to delete it, then add it again.
   - After the supervisor approves a day, employees can no longer change it.

## Supervisor screen / หน้าหัวหน้างาน

- **Today board**: who has recorded work, their start/end, last entry and hours, and who has not recorded anything yet.
- **Review day**: click a person on the board to fix clock times or activity entries, enter Reviewed by / Approved by, then **Approve**. You can also add a day for an employee and fill in the entries.
- **Shift report**: Plan vs Actual (Export / Domestics / Transfer / Inbound), manpower with FL/Tablet/Phone numbers, support to other sites, free space, and the handover note.
- **Employees**: add, edit or deactivate staff, or re-import them from the Excel file.
- **Export** (CSV files that open in Excel; Thai text is supported):
  - *TP task sheet*: Fixed / Overtime tasks (hours ÷ 8) and qty per cost center and activity per day, to fill in the TP 2026 file
  - *Time sheet*: same columns as `Time Styrenix Offsite.xlsx` (nWorkUnit, nOT1_5, nOT3)
  - *Activity summary*: hours per activity per person per day
  - *Customer hours*: hours and qty per customer and activity, per person per day
  - *Support hrs*: support to other sites, split into Normal / OT1.5 / OT3
  - *Raw activity log*: every timer entry

## Hours rules (`config.json`)

These rules reproduce the values in the current Time sheet:

| Shift | Window | Normal | OT |
|---|---|---|---|
| D12 | 08:00–18:30 | 9.5 | OT1.5 after 18:30, rounded down to 30 min |
| D7 | 07:00–17:30 | 9.5 | after 17:30 |
| D18 | 10:00–20:30 | 9.5 | after 20:30 |
| D10 | 08:00–17:00 | 8 | after 17:00 |
| D11 | 08:00–18:00 | 9 | after 18:00 |
| D9 | 08:00–13:00 | 4 | after 13:00 |
| D30 (Mgr) | flexible | time on site − 1 h break | none |
| OFF / holiday | — | 0 | first 8 h = OT1.5, beyond = OT3 |

- A 1-hour break is deducted when the time worked is 5 hours or more.
- Coming in early does not add OT.
- Add public holidays to `"holidays": ["2026-12-31", ...]`.
- The `NIGHT` shift (20:00–06:30) is a placeholder; please set the correct times.
- Supervisors can override any day's hours by ticking "Set hours manually".

You can also edit the activity list, the **customer list** (`customers`) and the support-site list in `config.json`. Restart the server after changing that file.

## Employees

On first start, the app imports employees from `../activity sheet/Time Styrenix Offsite.xlsx` (Master + Sheet1). To refresh the list later, run `python3 import_employees.py [file.xlsx]` or use **Employees › Re-import**. Some codes have no name in that file; add their names on the Employees tab.

## Data & backup

All records are kept in `data/activity.db`. To back up, copy that file (for example, daily to a shared drive).
