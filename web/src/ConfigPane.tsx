import { Button, Field, Input, Notice, SegmentedControl, Select, Textarea } from "@pluscosmic/ui";
import { useEffect, useMemo, useState } from "react";
import { readPolicyMeta, type PolicyEdit } from "../../src/policy/edit";
import type { PolicyVarValue } from "../../src/policy/types";
import type { RepoSettingsInfo, RunnerStatus } from "./api";
import { copy } from "./copy/app";

const text = copy.config;
const VAR_NAME = /^[a-z][a-z0-9_]*$/;
const MERGE_METHODS = ["squash", "merge", "rebase"] as const;

interface ConfigPaneProps {
  isShared: boolean;
  inheriting: boolean;
  source: string;
  sharedSource: string | null;
  repoInstructionsFile: string | null;
  hasSavedOverride: boolean;
  runner: RunnerStatus;
  repoSettings: RepoSettingsInfo | null;
  globalWebhookUrl: string | null;
  hasWebhookSecret: boolean;
  hasDiscordWebhook: boolean;
  busy: boolean;
  apply: (edit: PolicyEdit) => boolean;
  onSaveGlobalSettings: (settings: { webhookUrl?: string | null; discordWebhookUrl?: string | null }) => Promise<void>;
  onSaveRepoSettings: (settings: {
    autoMerge?: boolean;
    mergeMethod?: "squash" | "merge" | "rebase";
    webhookUrl?: string | null;
  }) => Promise<void>;
  onOpenShared: () => void;
  onResetOverrides: () => void;
}

function formatVar(value: PolicyVarValue): string {
  return Array.isArray(value) ? value.join(", ") : String(value);
}

function VarRow({
  name,
  value,
  sharedDefault,
  overridden,
  inheriting,
  onChange,
  onRemove,
}: {
  name: string;
  value: PolicyVarValue;
  sharedDefault: PolicyVarValue | undefined;
  overridden: boolean;
  inheriting: boolean;
  onChange: (next: PolicyVarValue) => void;
  onRemove: () => void;
}) {
  const isList = Array.isArray(value) || Array.isArray(sharedDefault);
  const serialized = Array.isArray(value) ? value.join("\n") : String(value);
  const [typed, setTyped] = useState(serialized);

  useEffect(() => {
    setTyped(serialized);
  }, [serialized]);

  const commit = (raw: string) => {
    if (isList) {
      const items = raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (items.length > 0) onChange(items);
    } else {
      const trimmed = raw.trim();
      if (trimmed.length > 0) onChange(trimmed);
    }
  };

  return (
    <div className="wl-var-card">
      <div className="wl-var-head">
        <span className="wl-code wl-var-name">{name}</span>
        {inheriting && sharedDefault !== undefined ? (
          overridden ? (
            <Button size="sm" variant="ghost" onClick={onRemove}>
              {text.varReset}
            </Button>
          ) : null
        ) : (
          <Button size="sm" variant="ghost" onClick={onRemove}>
            {text.varRemove}
          </Button>
        )}
      </div>
      {inheriting && sharedDefault !== undefined ? (
        <p className="wl-muted wl-var-default">
          {overridden ? text.varOverridden : text.varInherited(formatVar(sharedDefault))}
        </p>
      ) : null}
      {isList ? (
        <Textarea
          className="wl-code"
          rows={Math.min(6, Math.max(2, typed.split("\n").length))}
          value={typed}
          spellCheck={false}
          aria-label={name}
          onChange={(event) => {
            setTyped(event.target.value);
            commit(event.target.value);
          }}
        />
      ) : (
        <Input
          className="wl-code"
          value={typed}
          spellCheck={false}
          aria-label={name}
          onChange={(event) => {
            setTyped(event.target.value);
            commit(event.target.value);
          }}
        />
      )}
    </div>
  );
}

export function ConfigPane({
  isShared,
  inheriting,
  source,
  sharedSource,
  repoInstructionsFile,
  hasSavedOverride,
  runner,
  repoSettings,
  globalWebhookUrl,
  hasWebhookSecret,
  hasDiscordWebhook,
  busy,
  apply,
  onSaveGlobalSettings,
  onSaveRepoSettings,
  onOpenShared,
  onResetOverrides,
}: ConfigPaneProps) {
  const localMeta = useMemo(() => readPolicyMeta(source), [source]);
  const sharedMeta = useMemo(() => readPolicyMeta(sharedSource ?? ""), [sharedSource]);

  const [instructions, setInstructions] = useState(localMeta.instructions);
  useEffect(() => {
    setInstructions((current) => (current.trim() === localMeta.instructions ? current : localMeta.instructions));
  }, [localMeta.instructions]);

  const savedWebhook = isShared ? (globalWebhookUrl ?? "") : (repoSettings?.webhookUrl ?? "");
  const [webhookInput, setWebhookInput] = useState(savedWebhook);
  useEffect(() => {
    setWebhookInput(savedWebhook);
  }, [savedWebhook]);
  const [savingSettings, setSavingSettings] = useState(false);
  const [discordInput, setDiscordInput] = useState("");
  const [savingDiscord, setSavingDiscord] = useState(false);

  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<"list" | "text">("list");

  const effectiveReview = localMeta.review ?? sharedMeta.review ?? { maxRounds: 3, model: null };
  const reviewModels = [
    { value: "", label: text.reviewModelDefault },
    ...runner.models.map((m) => ({ value: m, label: m })),
    ...(effectiveReview.model && !runner.models.includes(effectiveReview.model)
      ? [{ value: effectiveReview.model, label: effectiveReview.model }]
      : []),
  ];

  const varKeys = useMemo(() => {
    const keys = new Set<string>();
    if (inheriting) {
      for (const k of Object.keys(sharedMeta.vars)) keys.add(k);
    }
    for (const k of Object.keys(localMeta.vars)) keys.add(k);
    return [...keys];
  }, [inheriting, sharedMeta.vars, localMeta.vars]);

  const canAddVar = VAR_NAME.test(newName.trim()) && !varKeys.includes(newName.trim());

  const addVar = () => {
    const key = newName.trim();
    if (!VAR_NAME.test(key)) return;
    const initial: PolicyVarValue = newKind === "list" ? ["**/*"] : "value";
    if (apply({ type: "set_var", name: key, value: initial })) {
      setNewName("");
    }
  };

  return (
    <div className="wl-inspector">
      <header>
        <p className="ui-eyebrow">{isShared ? text.sharedEyebrow : text.repoEyebrow}</p>
        <h2 className="wl-heading">{isShared ? text.sharedTitle : text.repoTitle}</h2>
        <p className="wl-muted">{isShared ? text.sharedBody : text.repoInheriting}</p>
      </header>

      {!isShared && inheriting ? (
        <div className="wl-config-actions">
          <Button size="sm" onClick={onOpenShared}>
            {text.openShared}
          </Button>
          {hasSavedOverride ? (
            <Button size="sm" variant="danger" disabled={busy} onClick={onResetOverrides}>
              {copy.toolbar.resetOverrides}
            </Button>
          ) : null}
        </div>
      ) : null}

      {!isShared && repoSettings ? (
        <section className="wl-section">
          <h3 className="ui-eyebrow">{text.automationTitle}</h3>
          <Field label={text.automationTitle} hint={text.automationHint}>
            <SegmentedControl
              aria-label={text.automationTitle}
              value={repoSettings.autoMerge ? "auto" : "shadow"}
              options={[
                { value: "shadow", label: text.automationShadow },
                { value: "auto", label: text.automationAutoMerge },
              ]}
              onChange={(mode) => {
                setSavingSettings(true);
                void onSaveRepoSettings({ autoMerge: mode === "auto" }).finally(() => setSavingSettings(false));
              }}
            />
          </Field>
          {repoSettings.autoMerge ? (
            <Field label={text.mergeMethod}>
              <SegmentedControl
                aria-label={text.mergeMethod}
                value={repoSettings.mergeMethod}
                options={MERGE_METHODS.map((m) => ({ value: m, label: text.mergeMethods[m] }))}
                onChange={(mergeMethod) => {
                  setSavingSettings(true);
                  void onSaveRepoSettings({ mergeMethod }).finally(() => setSavingSettings(false));
                }}
              />
            </Field>
          ) : null}
        </section>
      ) : null}

      {isShared ? (
        <section className="wl-section">
          <h3 className="ui-eyebrow">{text.reviewTitle}</h3>
          <Field label={text.reviewMaxRounds} hint={text.reviewMaxRoundsHint}>
            <Input
              type="number"
              min={1}
              max={10}
              className="wl-code"
              value={String(effectiveReview.maxRounds)}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 10) {
                  apply({ type: "set_review", maxRounds: parsed });
                }
              }}
            />
          </Field>
          <Field label={text.reviewModel}>
            <Select
              aria-label={text.reviewModel}
              value={effectiveReview.model ?? ""}
              options={reviewModels}
              onValueChange={(value) => apply({ type: "set_review", model: value === "" ? null : value })}
            />
          </Field>
        </section>
      ) : null}

      <form
        className="wl-section"
        onSubmit={(event) => {
          event.preventDefault();
          setSavingSettings(true);
          const nextUrl = webhookInput.trim() || null;
          const run = isShared
            ? onSaveGlobalSettings({ webhookUrl: nextUrl })
            : onSaveRepoSettings({ webhookUrl: nextUrl });
          void run.finally(() => setSavingSettings(false));
        }}
      >
        <h3 className="ui-eyebrow">{text.webhookTitle}</h3>
        <Field label={text.webhookTitle} hint={isShared ? text.webhookGlobalHint : text.webhookRepoHint}>
          <Input
            className="wl-code"
            value={webhookInput}
            placeholder={!isShared && globalWebhookUrl ? globalWebhookUrl : text.webhookPlaceholder}
            spellCheck={false}
            onChange={(event) => setWebhookInput(event.target.value)}
          />
        </Field>
        <p className="wl-muted">{hasWebhookSecret ? text.webhookSigned : text.webhookUnsigned}</p>
        <div>
          <Button type="submit" size="sm" disabled={savingSettings || webhookInput.trim() === savedWebhook}>
            {text.webhookSave}
          </Button>
        </div>
      </form>

      {isShared ? (
        <form
          className="wl-section"
          onSubmit={(event) => {
            event.preventDefault();
            const nextUrl = discordInput.trim();
            if (!nextUrl) return;
            setSavingDiscord(true);
            void onSaveGlobalSettings({ discordWebhookUrl: nextUrl })
              .then(() => setDiscordInput(""))
              .finally(() => setSavingDiscord(false));
          }}
        >
          <h3 className="ui-eyebrow">{text.discordTitle}</h3>
          <Field label={text.discordTitle} hint={text.discordHint}>
            <Input
              type="password"
              className="wl-code"
              value={discordInput}
              placeholder={text.discordPlaceholder}
              spellCheck={false}
              onChange={(event) => setDiscordInput(event.target.value)}
            />
          </Field>
          <p className="wl-muted">{hasDiscordWebhook ? text.discordConfigured : text.discordUnconfigured}</p>
          <div className="wl-run-actions">
            <Button type="submit" size="sm" disabled={savingDiscord || !discordInput.trim()}>
              {text.discordSave}
            </Button>
            {hasDiscordWebhook ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={savingDiscord}
                onClick={() => {
                  setSavingDiscord(true);
                  void onSaveGlobalSettings({ discordWebhookUrl: null }).finally(() => setSavingDiscord(false));
                }}
              >
                {text.discordClear}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}

      <section className="wl-section">
        <h3 className="ui-eyebrow">{text.varsTitle}</h3>
        {varKeys.length === 0 ? (
          <p className="wl-muted">{text.varsNone}</p>
        ) : (
          <div className="wl-var-list">
            {varKeys.map((key) => {
              const overridden = Object.hasOwn(localMeta.vars, key);
              const sharedDefault = Object.hasOwn(sharedMeta.vars, key) ? sharedMeta.vars[key] : undefined;
              const effective = overridden ? localMeta.vars[key]! : (sharedDefault ?? "");
              return (
                <VarRow
                  key={key}
                  name={key}
                  value={effective}
                  sharedDefault={sharedDefault}
                  overridden={overridden}
                  inheriting={inheriting}
                  onChange={(value) => apply({ type: "set_var", name: key, value })}
                  onRemove={() => apply({ type: "set_var", name: key, value: null })}
                />
              );
            })}
          </div>
        )}
      </section>

      <form
        className="wl-section"
        onSubmit={(event) => {
          event.preventDefault();
          if (canAddVar) addVar();
        }}
      >
        <h3 className="ui-eyebrow">{text.varAddTitle}</h3>
        <Field label={text.varName} hint={text.varNameHint}>
          <Input
            className="wl-code"
            value={newName}
            spellCheck={false}
            onChange={(event) => setNewName(event.target.value)}
          />
        </Field>
        <Field label={text.varKind}>
          <SegmentedControl
            aria-label={text.varKind}
            value={newKind}
            options={[
              { value: "list", label: text.varKindList },
              { value: "text", label: text.varKindText },
            ]}
            onChange={setNewKind}
          />
        </Field>
        <div>
          <Button type="submit" size="sm" disabled={!canAddVar}>
            {text.varAdd}
          </Button>
        </div>
      </form>

      <section className="wl-section">
        <Field label={text.instructionsTitle} hint={isShared ? text.instructionsSharedHint : text.instructionsRepoHint}>
          <Textarea
            className="wl-question"
            rows={6}
            placeholder={text.instructionsPlaceholder}
            value={instructions}
            onChange={(event) => {
              const next = event.target.value;
              setInstructions(next);
              apply({ type: "set_instructions", text: next.trim() ? next : null });
            }}
          />
        </Field>
      </section>

      {!isShared && repoInstructionsFile?.trim() ? (
        <section className="wl-section">
          <h3 className="ui-eyebrow">{text.instructionsFileTitle}</h3>
          <Notice tone="info" compact>
            {text.instructionsFileHint}
          </Notice>
          <pre className="wl-code wl-instructions-file">{repoInstructionsFile.trim()}</pre>
        </section>
      ) : null}
    </div>
  );
}
