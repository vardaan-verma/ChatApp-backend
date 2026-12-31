import ExcelJS from "exceljs";
import type { Prisma } from "@prisma/client";

export interface ExportableWorkRow {
  id: string;
  mode: "ONLINE" | "OFFLINE";
  status: "PENDING" | "DONE";
  customerName: string;
  vehicleNumber: string;
  customerContact: string;
  services: string[];
  otherServiceNote: string | null;
  amountInr: Prisma.Decimal;
  upiAmountInr: Prisma.Decimal;
  cashAmountInr: Prisma.Decimal;
  isPaid: boolean;
  otpPhone?: string | null;
  otpVerified?: boolean;
  otpBypassReason?: string | null;
  createdAt: Date;
  completedAt: Date | null;
  employee: {
    userId: string;
    displayName: string | null;
    admin?: {
      userId: string;
      displayName: string | null;
    } | null;
  };
  client: {
    userId: string;
    displayName: string | null;
  } | null;
  paymentRequest: {
    status: "PENDING" | "PAID" | "CANCELLED";
  } | null;
}

const IST_OFFSET_MS = 330 * 60 * 1000;

function formatIstDateTime(date: Date): string {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const ymd = ist.toISOString().slice(0, 10);
  const hms = ist.toISOString().slice(11, 16);
  return `${ymd} ${hms}`;
}

function formatServices(services: string[], otherNote: string | null): string {
  return services
    .map((s) => (s === "Others" && otherNote ? `Others (${otherNote})` : s))
    .join(", ");
}

function resolvePaymentStatus(row: ExportableWorkRow): string {
  if (row.mode === "OFFLINE") {
    return row.isPaid ? "PAID" : "UNPAID";
  }
  if (row.paymentRequest?.status === "PAID") return "PAID";
  if (row.paymentRequest?.status === "PENDING") return "REQUESTED";
  return row.status === "DONE" ? "UNBILLED" : "PENDING";
}

function resolveUpiAndCash(row: ExportableWorkRow): { upi: number; cash: number } {
  const amt = Number(row.amountInr.toString());
  if (row.mode === "OFFLINE") {
    return {
      upi: Number(row.upiAmountInr.toString()),
      cash: Number(row.cashAmountInr.toString()),
    };
  }
  if (row.paymentRequest?.status === "PAID") {
    return { upi: amt, cash: 0 };
  }
  return { upi: 0, cash: 0 };
}

export async function buildWorksExcelBuffer(
  rows: ExportableWorkRow[],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "InsureTalk";
  workbook.created = new Date();

  // Sheet 1: Customer Summary (aggregated per customer)
  const summarySheet = workbook.addWorksheet("Customer Summary");
  summarySheet.columns = [
    { header: "Customer Name", key: "customerName", width: 24 },
    { header: "Contact", key: "customerContact", width: 18 },
    { header: "Client / Agent", key: "client", width: 22 },
    { header: "Total Jobs", key: "totalJobs", width: 12 },
    { header: "Services Done", key: "services", width: 38 },
    { header: "Total Amount (INR)", key: "totalAmount", width: 18 },
    { header: "UPI (INR)", key: "upi", width: 14 },
    { header: "Cash (INR)", key: "cash", width: 14 },
    { header: "Admin", key: "admin", width: 20 },
    { header: "Employees", key: "employees", width: 24 },
  ];

  const customerMap = new Map<
    string,
    {
      customerName: string;
      customerContact: string;
      clients: Set<string>;
      totalJobs: number;
      services: Set<string>;
      totalAmount: number;
      upi: number;
      cash: number;
      admins: Set<string>;
      employees: Set<string>;
    }
  >();

  for (const row of rows) {
    const key = `${row.customerName.trim().toLowerCase()}|${row.customerContact.trim()}`;
    const amt = Number(row.amountInr.toString());
    const { upi, cash } = resolveUpiAndCash(row);
    const svcText = formatServices(row.services, row.otherServiceNote);
    const empLabel = row.employee.displayName || row.employee.userId;
    const admLabel =
      row.employee.admin?.displayName ||
      row.employee.admin?.userId ||
      "Primary Admin";
    const clientLabel = row.client
      ? row.client.displayName || row.client.userId
      : "Offline Direct";

    let entry = customerMap.get(key);
    if (!entry) {
      entry = {
        customerName: row.customerName,
        customerContact: row.customerContact,
        clients: new Set<string>(),
        totalJobs: 0,
        services: new Set<string>(),
        totalAmount: 0,
        upi: 0,
        cash: 0,
        admins: new Set<string>(),
        employees: new Set<string>(),
      };
      customerMap.set(key, entry);
    }

    entry.clients.add(clientLabel);
    entry.totalJobs += 1;
    if (svcText) {
      for (const s of svcText.split(", ")) {
        entry.services.add(s);
      }
    }
    entry.totalAmount += amt;
    entry.upi += upi;
    entry.cash += cash;
    entry.admins.add(admLabel);
    entry.employees.add(empLabel);
  }

  for (const item of customerMap.values()) {
    summarySheet.addRow({
      customerName: item.customerName,
      customerContact: item.customerContact,
      client: Array.from(item.clients).join(", "),
      totalJobs: item.totalJobs,
      services: Array.from(item.services).join(", "),
      totalAmount: Number(item.totalAmount.toFixed(2)),
      upi: Number(item.upi.toFixed(2)),
      cash: Number(item.cash.toFixed(2)),
      admin: Array.from(item.admins).join(", "),
      employees: Array.from(item.employees).join(", "),
    });
  }

  // Sheet 2: All Jobs (granular per job row)
  const jobsSheet = workbook.addWorksheet("All Jobs");
  jobsSheet.columns = [
    { header: "Date & Time (IST)", key: "dateTime", width: 18 },
    { header: "Mode", key: "mode", width: 10 },
    { header: "Customer Name", key: "customerName", width: 22 },
    { header: "Contact", key: "customerContact", width: 16 },
    { header: "Vehicle Number", key: "vehicleNumber", width: 16 },
    { header: "Services Done", key: "services", width: 34 },
    { header: "Total Amount (INR)", key: "amount", width: 18 },
    { header: "UPI (INR)", key: "upi", width: 14 },
    { header: "Cash (INR)", key: "cash", width: 14 },
    { header: "Payment Status", key: "paymentStatus", width: 14 },
    { header: "OTP Status", key: "otpStatus", width: 16 },
    { header: "OTP / Bypass Reason", key: "otpNote", width: 28 },
    { header: "Client / Agent", key: "client", width: 20 },
    { header: "Employee", key: "employee", width: 20 },
    { header: "Admin", key: "admin", width: 20 },
  ];

  for (const row of rows) {
    const amt = Number(row.amountInr.toString());
    const { upi, cash } = resolveUpiAndCash(row);
    const empLabel = row.employee.displayName || row.employee.userId;
    const admLabel =
      row.employee.admin?.displayName ||
      row.employee.admin?.userId ||
      "Primary Admin";
    const clientLabel = row.client
      ? `${row.client.displayName || row.client.userId} (@${row.client.userId})`
      : "Offline Direct";

    jobsSheet.addRow({
      dateTime: formatIstDateTime(row.completedAt || row.createdAt),
      mode: row.mode,
      customerName: row.customerName,
      customerContact: row.customerContact,
      vehicleNumber: row.vehicleNumber,
      services: formatServices(row.services, row.otherServiceNote),
      amount: Number(amt.toFixed(2)),
      upi: Number(upi.toFixed(2)),
      cash: Number(cash.toFixed(2)),
      paymentStatus: resolvePaymentStatus(row),
      otpStatus:
        row.mode !== "OFFLINE"
          ? "N/A"
          : !row.isPaid
            ? "Unpaid"
            : row.otpVerified
              ? "OTP Verified"
              : "Paid (No OTP)",
      otpNote:
        row.mode !== "OFFLINE"
          ? ""
          : row.otpVerified
            ? row.otpPhone || ""
            : row.otpBypassReason || "",
      client: clientLabel,
      employee: `${empLabel} (@${row.employee.userId})`,
      admin: admLabel,
    });
  }

  for (const sheet of [summarySheet, jobsSheet]) {
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
    headerRow.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1E3F73" },
    };
    sheet.views = [{ state: "frozen", ySplit: 1 }];
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
