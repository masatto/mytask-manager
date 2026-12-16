package com.masatto.mytask.plan.dto;

import java.time.LocalDate;
import java.time.LocalTime;
import java.util.List;

import com.fasterxml.jackson.annotation.JsonFormat;
import com.masatto.mytask.rule.dto.PatternDto;
import com.masatto.mytask.task.Priority;

/**
 * 計画の取り込みの結果（api-design 9章）。dryRun でも同じ形で返し、id だけが null になる。
 *
 * @param created 登録した（dryRun では登録する）親タスクの数
 * @param updated 同じタイトルの未完了の親タスクを更新した（dryRun では更新する）数。updateExisting のときだけ 1 以上
 * @param skipped 同じタイトルの親タスクがあるため飛ばした数
 * @param rulesCreated 登録した（dryRun では登録する）繰り返しルールの数
 * @param rulesSkipped 同じタイトルのルールがあるため飛ばした数
 */
public record PlanImportResponse(int created, int updated, int skipped, List<Row> tasks, int rulesCreated, int rulesSkipped,
        List<RuleRow> rules) {

    /** UPDATE は親タスクの行だけ（繰り返しルールは CREATE か SKIP_DUPLICATE） */
    public enum Action {
        CREATE, UPDATE, SKIP_DUPLICATE
    }

    /** サブタスクの扱い。UPDATE と KEEP は、更新する親の既存のサブタスクとタイトルが合ったもの（KEEP は完了済みで変えない） */
    public enum SubAction {
        CREATE, UPDATE, KEEP
    }

    /** @param id 登録した親タスクの ID（dryRun と飛ばした行では null）。更新する行では、dryRun でも更新先の ID */
    public record Row(
            Action action,
            Long id,
            String title,
            LocalDate dueDate,
            @JsonFormat(pattern = "HH:mm") LocalTime dueTime,
            Priority priority,
            boolean done,
            Integer estimateMinutes,
            List<SubRow> subtasks) {
    }

    /**
     * @param action    更新する親の行では、追加・更新・そのまま のどれか。新しく作る親の行ではすべて CREATE
     * @param scheduled 期限を自動で割り振ったか（AI の JSON に期限が無かったもの）
     */
    public record SubRow(String title, SubAction action, boolean done, Integer estimateMinutes, LocalDate dueDate,
            boolean scheduled) {
    }

    /**
     * 繰り返しルール1件。
     *
     * @param nextDates 今日以降の発生日（最大3件。手動のルールは空）
     */
    public record RuleRow(
            Action action,
            Long id,
            String title,
            PatternDto pattern,
            LocalDate startDate,
            LocalDate endDate,
            @JsonFormat(pattern = "HH:mm") LocalTime dueTime,
            Priority priority,
            Integer estimateMinutes,
            List<RuleSubRow> subtasks,
            List<LocalDate> nextDates) {
    }

    public record RuleSubRow(String title, Integer estimateMinutes) {
    }
}
