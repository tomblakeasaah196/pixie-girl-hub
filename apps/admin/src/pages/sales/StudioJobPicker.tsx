/**
 * "Which job?" — shown when an order's Studio button is tapped and the order
 * has more than one Studio job (one per styled hair / service line).
 *
 * Before this, the button silently opened jobs[0], the most recently created
 * job; an order's jobs are usually created in the same instant, so which one
 * opened was effectively random. Now staff pick one, or "Open all" lands on the
 * Stylist Studio board narrowed to just this order's jobs.
 */
import { Scissors, LayoutGrid } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button, Pill } from "@/components/ui/primitives";
import type { Tone } from "@/components/ui/primitives";
import { money } from "@/lib/format";
import type { OrderServiceJob } from "./api";

export function StudioJobPicker({
  open,
  orderNumber,
  jobs,
  statusMeta,
  onPick,
  onOpenAll,
  onClose,
}: {
  open: boolean;
  orderNumber: string;
  jobs: OrderServiceJob[];
  statusMeta: Record<string, { label: string; tone: Tone }>;
  onPick: (jobId: string) => void;
  onOpenAll: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      title={`${orderNumber} has ${jobs.length} Studio jobs`}
      footer={
        <div className="flex items-center justify-between gap-2 w-full">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            icon={<LayoutGrid className="w-3.5 h-3.5" />}
            onClick={onOpenAll}
          >
            Open all on the board
          </Button>
        </div>
      }
    >
      <p className="text-[12px] text-text-muted mb-3">
        Pick the one to open, or open all to see only this order&apos;s jobs on
        the Stylist Studio board.
      </p>
      <ul className="space-y-2">
        {jobs.map((j) => {
          const meta = statusMeta[j.status] ?? {
            label: j.status,
            tone: "neutral" as Tone,
          };
          const what =
            j.styled_product_name || j.hair_description || "Styling service";
          return (
            <li key={j.job_id}>
              <button
                type="button"
                onClick={() => onPick(j.job_id)}
                className="w-full text-left rounded-[12px] border border-border hover:border-accent/50 hover:bg-accent/10 transition-colors p-3 flex items-center gap-3"
              >
                {j.styled_product_image_url ? (
                  <img
                    src={j.styled_product_image_url}
                    alt=""
                    className="w-11 h-11 rounded-[8px] object-cover shrink-0"
                  />
                ) : (
                  <span className="w-11 h-11 rounded-[8px] bg-surface-2 grid place-items-center shrink-0">
                    <Scissors className="w-4 h-4 text-text-faint" />
                  </span>
                )}
                <span className="flex-1 min-w-0">
                  <span className="block font-semibold text-sm truncate">
                    {what}
                  </span>
                  <span className="block text-[12px] text-text-muted">
                    {j.job_number}
                    {j.assigned_staff_name
                      ? ` · ${j.assigned_staff_name}`
                      : " · no stylist yet"}
                    {j.agreed_cost_ngn
                      ? ` · ${money(Number(j.agreed_cost_ngn))}`
                      : ""}
                  </span>
                </span>
                <Pill tone={meta.tone}>{meta.label}</Pill>
              </button>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
