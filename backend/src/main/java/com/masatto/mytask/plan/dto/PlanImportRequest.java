package com.masatto.mytask.plan.dto;

import java.util.List;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

/**
 * POST /api/plan-import（api-design 9章）。AI が出力した作業分割をまとめて登録する。
 * 日付・時刻・優先度は、どの項目が誤っているかを返せるように文字列で受けてサービスで解釈する。
 *
 * @param scheduleSubtasks 期限のないサブタスクに、ステップの期間の中で期限を割り振るか（省略時は割り振る。api-design 11.2）
 * @param rules 繰り返しルール（api-design 9.2）。tasks と rules の少なくとも一方に1件以上必要
 * @param updateExisting 同じタイトルの未完了の親タスクを、飛ばさずに更新するか（再計画。api-design 9.3。省略時は飛ばす）
 */
public record PlanImportRequest(
        Long areaId,
        Boolean scheduleSubtasks,
        Boolean updateExisting,
        @Size(max = 100, message = "親タスクは100件までです") List<@Valid PlanTask> tasks,
        @Size(max = 50, message = "繰り返しは50件までです") List<@Valid PlanRule> rules) {

    public record PlanTask(
            @NotBlank(message = "タイトルは必須です") @Size(max = 200, message = "タイトルは200文字以内にしてください") String title,
            @Size(max = 10000, message = "メモは10000文字以内にしてください") String memo,
            String dueDate,
            String dueTime,
            String priority,
            Boolean done,
            @Min(value = 1, message = "目安時間は1〜9999分にしてください") @Max(value = 9999, message = "目安時間は1〜9999分にしてください") Integer estimateMinutes,
            @Size(max = 50, message = "サブタスクは50件までです") List<@Valid PlanSubtask> subtasks) {
    }

    public record PlanSubtask(
            @NotBlank(message = "タイトルは必須です") @Size(max = 200, message = "タイトルは200文字以内にしてください") String title,
            @Size(max = 10000, message = "メモは10000文字以内にしてください") String memo,
            String dueDate,
            String dueTime,
            String priority,
            Boolean done,
            @Min(value = 1, message = "目安時間は1〜9999分にしてください") @Max(value = 9999, message = "目安時間は1〜9999分にしてください") Integer estimateMinutes) {
    }

    /** 繰り返しルール。パターン・日付・時刻・優先度は文字列で受けてサービスで解釈する */
    public record PlanRule(
            @NotBlank(message = "タイトルは必須です") @Size(max = 200, message = "タイトルは200文字以内にしてください") String title,
            @Size(max = 10000, message = "メモは10000文字以内にしてください") String memo,
            String priority,
            String dueTime,
            @NotNull(message = "パターンは必須です") @Valid PlanPattern pattern,
            String startDate,
            String endDate,
            @Min(value = 1, message = "目安時間は1〜9999分にしてください") @Max(value = 9999, message = "目安時間は1〜9999分にしてください") Integer estimateMinutes,
            @Size(max = 20, message = "サブタスクのひな形は20件までです") List<@Valid PlanRuleSubtask> subtasks) {
    }

    /** @param dayOfMonth MONTHLY の日付（1〜31、末日は -1） */
    public record PlanPattern(
            @NotBlank(message = "パターンの種類は必須です") String type,
            List<String> daysOfWeek,
            Integer dayOfMonth) {
    }

    public record PlanRuleSubtask(
            @NotBlank(message = "タイトルは必須です") @Size(max = 200, message = "タイトルは200文字以内にしてください") String title,
            String priority,
            @Min(value = 1, message = "目安時間は1〜9999分にしてください") @Max(value = 9999, message = "目安時間は1〜9999分にしてください") Integer estimateMinutes) {
    }
}
