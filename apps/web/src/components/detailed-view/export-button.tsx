"use client";

import { useState } from "react";
import { FileDown, FileSpreadsheet } from "lucide-react";
import { Button, DriftStrip } from "@/components/cv";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";

/**
 * Export the comparison on screen (canvas board "Detailed View", the
 * toolbar).
 *
 * Secondary, never primary: the screen's one Ink button is "Compare periods"
 * in the toolbar beside it. While a format is running the button shows the
 * scanning drift strip (Button's `loading`) instead of a spinner, which is the
 * design system's one loading device.
 *
 * **Two formats, where there were three.** The PDF item is gone. It produced
 * nothing — like the other two it ran a 1.5-second `setTimeout` and logged to
 * the console — and the only honest PDF available here is the browser's own
 * print dialog against a print stylesheet, as `annual-export.tsx` offers for
 * the board pack. This screen's table is every pay component for every
 * employee side by side, so a print layout for it is real work rather than a
 * stylesheet: wide tables need column selection, repeating headers and page
 * breaks decided per period. An option that does nothing is worse than no
 * option, so it is removed rather than left to be fixed later.
 */

export type DetailedExportFormat = "xlsx" | "csv";

interface ExportButtonProps {
  hasData: boolean;
  onExport: (format: DetailedExportFormat) => Promise<void>;
}

const FORMATS: { value: DetailedExportFormat; label: string; icon: React.ReactNode }[] = [
  {
    value: "xlsx",
    label: "Excel workbook",
    icon: <FileSpreadsheet className="mr-2 h-4 w-4" aria-hidden="true" />,
  },
  { value: "csv", label: "CSV", icon: <FileDown className="mr-2 h-4 w-4" aria-hidden="true" /> },
];

export function ExportButton({ hasData, onExport }: ExportButtonProps) {
  const [exporting, setExporting] = useState<string | null>(null);

  const handleExport = async (format: DetailedExportFormat) => {
    setExporting(format);
    try {
      await onExport(format);
    } finally {
      setExporting(null);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          iconLeft="download"
          disabled={!hasData}
          loading={exporting !== null}
        >
          Export
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuLabel>Export as</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {FORMATS.map((format) => (
          <DropdownMenuItem
            key={format.value}
            onClick={() => handleExport(format.value)}
            disabled={exporting !== null}
          >
            {exporting === format.value ? (
              <DriftStrip count={5} size="xs" animate="scan" className="mr-2" />
            ) : (
              format.icon
            )}
            {format.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
