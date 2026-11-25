"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Printer, Trash2 } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  academicPlannerService,
  type PlannerListItem,
  type PlannerVersionPayload,
} from "@/services/academic-planner.service";
import { schoolsService } from "@/services/schools.service";
import { PlannerPrintSheet } from "@/components/planner/planner-print-sheet";
import { formatStatusLabel, friendlyApiErrorMessage } from "@/lib/display-labels";
import { formatDate } from "@/lib/utils";
import { useToast } from "@/providers/toast-provider";

type PlannersListProps = {
  planners: PlannerListItem[];
  plannerHref: (row: PlannerListItem) => string;
  allowDelete?: boolean;
};

export function PlannersList({ planners, plannerHref, allowDelete = true }: PlannersListProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [pendingDelete, setPendingDelete] = useState<PlannerListItem | null>(null);
  const [printingId, setPrintingId] = useState<string | null>(null);
  const [printPayload, setPrintPayload] = useState<PlannerVersionPayload | null>(null);

  const branding = useQuery({
    queryKey: ["school-branding"],
    queryFn: () => schoolsService.getBranding(),
    staleTime: 60 * 60 * 1000,
  });

  useEffect(() => {
    const clear = () => setPrintPayload(null);
    window.addEventListener("afterprint", clear);
    return () => window.removeEventListener("afterprint", clear);
  }, []);

  useEffect(() => {
    if (!printPayload || branding.isPending) return;
    const id = window.setTimeout(() => window.print(), 80);
    return () => window.clearTimeout(id);
  }, [printPayload, branding.isPending]);

  const printPlanner = async (row: PlannerListItem) => {
    if (!row.workingVersionId) {
      toast({
        title: "Nothing to print yet",
        description: "Open the planner and build the schedule first.",
        variant: "error",
      });
      return;
    }
    setPrintingId(row.id);
    try {
      const payload = await academicPlannerService.getVersion(row.id, row.workingVersionId);
      setPrintPayload(payload);
    } catch (err) {
      toast({
        title: "Could not print planner",
        description: friendlyApiErrorMessage(err),
        variant: "error",
      });
    } finally {
      setPrintingId(null);
    }
  };

  const remove = useMutation({
    mutationFn: (id: string) => academicPlannerService.archive(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["planners"] });
      toast({ title: "Planner deleted", variant: "success" });
      setPendingDelete(null);
    },
    onError: (err) => {
      toast({
        title: "Could not delete planner",
        description: friendlyApiErrorMessage(err),
        variant: "error",
      });
    },
  });

  const openPlanner = (row: PlannerListItem) => {
    router.push(plannerHref(row));
  };

  return (
    <>
      <div className="overflow-hidden rounded-lg border bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Class</TableHead>
            <TableHead>Subject</TableHead>
            <TableHead>Teacher</TableHead>
            <TableHead>Exam</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {planners.map((row) => (
            <TableRow
              key={row.id}
              className="cursor-pointer hover:bg-muted/50"
              onClick={() => openPlanner(row)}
            >
              <TableCell className="font-medium">{row.classLabel || row.title}</TableCell>
              <TableCell>{row.subjectName}</TableCell>
              <TableCell>{row.teacherName}</TableCell>
              <TableCell>{formatDate(row.examDate)}</TableCell>
              <TableCell>{formatStatusLabel(row.workingVersionStatus ?? row.status)}</TableCell>
              <TableCell className="text-right">
                <div className="flex items-center justify-end gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={printingId === row.id}
                    onClick={(event) => {
                      event.stopPropagation();
                      void printPlanner(row);
                    }}
                  >
                    <Printer className="h-4 w-4" aria-hidden />
                    {printingId === row.id ? "Preparing" : "Print"}
                  </Button>
                  {allowDelete && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      disabled={remove.isPending}
                      onClick={(event) => {
                        event.stopPropagation();
                        setPendingDelete(row);
                      }}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                      <span className="sr-only">Delete</span>
                    </Button>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      </div>

      <Dialog open={pendingDelete != null} onOpenChange={(open) => !open && setPendingDelete(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this planner?</DialogTitle>
            <DialogDescription>
              {pendingDelete
                ? `${pendingDelete.classLabel} · ${pendingDelete.subjectName} will be removed from your list. Teaching records already linked are not erased, but you will no longer open this plan in the workspace.`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" onClick={() => setPendingDelete(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isPending || !pendingDelete}
              onClick={() => pendingDelete && remove.mutate(pendingDelete.id)}
            >
              {remove.isPending ? "Deleting…" : "Delete planner"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {printPayload &&
        createPortal(
          <div id="planner-print" className="hidden">
            <PlannerPrintSheet
              payload={printPayload}
              schoolName={branding.data?.name}
              schoolLogo={branding.data?.logo}
            />
          </div>,
          document.body,
        )}
    </>
  );
}

export function plannerDetailHref(basePath: string, row: PlannerListItem): string {
  const v = row.workingVersionId;
  return v ? `${basePath}/${row.id}?v=${encodeURIComponent(v)}` : `${basePath}/${row.id}`;
}
