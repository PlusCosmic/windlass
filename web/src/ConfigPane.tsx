import { Button, Field, Input, Notice, SegmentedControl, Textarea } from "@pluscosmic/ui";
import { useEffect, useMemo, useState } from "react";
import { readPolicyMeta, type PolicyEdit } from "../../src/policy/edit";
import type { PolicyVarValue } from "../../src/policy/types";
import { copy } from "./copy/app";

const text = copy.config;
const VAR_NAME = /^[a-z][a-z0-9_]*$/;

interface ConfigPaneProps {
  isShared: boolean;
  inheriting: boolean;
  source: string;
  sharedSource: string | null;
  repoInstructionsFile: string | null;
  hasSavedOverride: boolean;
  busy: boolean;
  apply: (edit: PolicyEdit) => boolean;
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
  busy,
  apply,
  onOpenShared,
  onResetOverrides,
}: ConfigPaneProps) {
  const localMeta = useMemo(() => readPolicyMeta(source), [source]);
  const sharedMeta = useMemo(() => readPolicyMeta(sharedSource ?? ""), [sharedSource]);

  const [instructions, setInstructions] = useState(localMeta.instructions);
  useEffect(() => {
    setInstructions((current) => (current.trim() === localMeta.instructions ? current : localMeta.instructions));
  }, [localMeta.instructions]);

  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<"list" | "text">("list");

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
