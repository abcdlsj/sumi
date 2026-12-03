package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

// ProposeAgentCreate posts an interactive agent.create Action Card in the target conversation
// instead of silently provisioning the agent. Still requires agent.create permission.
func (s *Service) ProposeAgentCreate(ctx context.Context, actor domain.Member, in CreateAgentInput) (domain.Message, error) {
	ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermAgentCreate)
	if err != nil {
		return domain.Message{}, err
	}
	if !ok {
		return domain.Message{}, domain.NewError(domain.CodePermissionDenied, "missing agent.create permission")
	}
	name := strings.TrimSpace(in.DisplayName)
	if name != "" {
		if err := domain.ValidateDisplayName(name); err != nil {
			return domain.Message{}, err
		}
	}

	params := domain.AgentCreateCardParams{
		DisplayName: name,
		RoleText:    strings.TrimSpace(in.RoleText),
		ComputerID:  strings.TrimSpace(in.ComputerID),
	}
	// Preserve explicit driver suggestions without failing on incomplete fields or ever storing api_key.
	switch in.DriverKind {
	case domain.DriverACP:
		params.DriverKind = domain.DriverACP
		params.DriverConfig = in.DriverConfig.Redact(domain.DriverACP)
	case domain.DriverBuiltin:
		if strings.TrimSpace(in.DriverConfig.BaseURL) != "" || strings.TrimSpace(in.DriverConfig.Model) != "" {
			params.DriverKind = domain.DriverBuiltin
			redacted := in.DriverConfig.Redact(domain.DriverBuiltin)
			redacted.APIKeySet = nil
			params.DriverConfig = redacted
		}
	}
	paramsRaw, err := json.Marshal(params)
	if err != nil {
		return domain.Message{}, domain.WrapError(domain.CodeInternal, "encode action card params", err)
	}
	payload := domain.ActionCardPayload{
		Version:  1,
		CardType: domain.ActionCardAgentCreate,
		Status:   domain.ActionCardPending,
		Title:    "Create agent",
		Params:   paramsRaw,
	}
	payloadRaw, err := json.Marshal(payload)
	if err != nil {
		return domain.Message{}, domain.WrapError(domain.CodeInternal, "encode action card payload", err)
	}

	var msg domain.Message
	var events []domain.SpaceEvent

	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		targetConvID, err := resolveProposalConversationTx(ctx, tx, actor, in.SourceConversationID)
		if err != nil {
			return err
		}
		inserted, err := insertMessageTx(ctx, tx, targetConvID, actor, domain.MessageKindAction, "", domain.ActionActionCard, string(payloadRaw), false, nil)
		if err != nil {
			return err
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
			"message_id":      inserted.ID,
			"conversation_id": targetConvID,
			"seq":             inserted.Seq,
			"kind":            "action",
			"action_kind":     domain.ActionActionCard,
		})
		if err != nil {
			return err
		}
		msg = inserted
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Message{}, err
	}
	s.dispatchPostCommit(events, nil)
	return msg, nil
}

// resolveProposalConversationTx selects where an agent's confirmation card should appear:
// explicit source_conversation_id, then the agent's current focus conversation, then active #general.
func resolveProposalConversationTx(ctx context.Context, tx *sql.Tx, actor domain.Member, explicitConvID string) (string, error) {
	if explicitConvID != "" {
		meta, err := canAccessConversation(ctx, tx, actor, explicitConvID)
		if err != nil {
			return "", err
		}
		if err := checkNotArchived(ctx, tx, meta); err != nil {
			return "", err
		}
		return explicitConvID, nil
	}
	if actor.Kind == domain.MemberKindAgent {
		var focusID sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT focus_conversation_id FROM agents WHERE member_id = ?`, actor.ID).Scan(&focusID); err == nil && focusID.String != "" {
			if meta, err := canAccessConversation(ctx, tx, actor, focusID.String); err == nil {
				if err := checkNotArchived(ctx, tx, meta); err == nil {
					return focusID.String, nil
				}
			}
		}
	}
	var generalID string
	if err := tx.QueryRowContext(ctx,
		`SELECT id FROM conversations WHERE space_id = ? AND kind = 'public' AND slug = 'general' AND archived_at IS NULL`,
		actor.SpaceID,
	).Scan(&generalID); err == nil && generalID != "" {
		if _, err := canAccessConversation(ctx, tx, actor, generalID); err == nil {
			return generalID, nil
		}
	}
	return "", domain.NewError(domain.CodeInvalidArgument, "source_conversation_id is required to post a confirmation card")
}

// markActionCardExecutedTx atomically transitions a pending Action Card to executed inside the
// caller's write transaction, returning the card's conversation_id and a message.updated event.
func markActionCardExecutedTx(
	ctx context.Context,
	tx *sql.Tx,
	actor domain.Member,
	messageID string,
	expectedType domain.ActionCardType,
	result any,
	now time.Time,
) (string, domain.SpaceEvent, error) {
	var convID, payloadRaw string
	err := tx.QueryRowContext(ctx,
		`SELECT conversation_id, payload_json
		 FROM messages
		 WHERE id = ? AND space_id = ? AND kind = 'action' AND action_kind = ? AND deleted_at IS NULL`,
		messageID, actor.SpaceID, string(domain.ActionActionCard),
	).Scan(&convID, &payloadRaw)
	if errors.Is(err, sql.ErrNoRows) {
		return "", domain.SpaceEvent{}, domain.NewError(domain.CodeNotFound, "action card not found")
	}
	if err != nil {
		return "", domain.SpaceEvent{}, domain.WrapError(domain.CodeInternal, "load action card", err)
	}
	if _, err := canAccessConversation(ctx, tx, actor, convID); err != nil {
		return "", domain.SpaceEvent{}, err
	}
	var payload domain.ActionCardPayload
	if err := json.Unmarshal([]byte(payloadRaw), &payload); err != nil {
		return "", domain.SpaceEvent{}, domain.NewError(domain.CodeInternal, "corrupt action card payload")
	}
	if payload.CardType != expectedType {
		return "", domain.SpaceEvent{}, domain.NewError(domain.CodeInvalidArgument, "action card type mismatch")
	}
	if payload.Status != domain.ActionCardPending {
		return "", domain.SpaceEvent{}, domain.NewError(domain.CodeConflict, "action card is no longer pending")
	}
	resRaw, err := json.Marshal(result)
	if err != nil {
		return "", domain.SpaceEvent{}, domain.WrapError(domain.CodeInternal, "encode action card result", err)
	}
	payload.Status = domain.ActionCardExecuted
	payload.Result = resRaw
	payload.ExecutedByMemberID = actor.ID
	payload.ExecutedByName = actor.DisplayName
	payload.ExecutedAt = &now

	nextRaw, err := json.Marshal(payload)
	if err != nil {
		return "", domain.SpaceEvent{}, domain.WrapError(domain.CodeInternal, "encode updated action card", err)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE messages SET payload_json = ?, edited_at = ? WHERE id = ?`,
		string(nextRaw), store.FormatTime(now), messageID,
	); err != nil {
		return "", domain.SpaceEvent{}, domain.WrapError(domain.CodeInternal, "update action card", err)
	}
	ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.updated", map[string]any{
		"message_id":      messageID,
		"conversation_id": convID,
		"action_kind":     domain.ActionActionCard,
	})
	if err != nil {
		return "", domain.SpaceEvent{}, err
	}
	return convID, ev, nil
}

// DismissActionCard marks a pending Action Card as dismissed.
// Governance cards (e.g. agent.create) require an owner or admin; interactive command.panel cards
// can be dismissed by any human participant with access to the conversation.
func (s *Service) DismissActionCard(ctx context.Context, actor domain.Member, messageID string) (domain.ActionCardPayload, error) {
	if actor.Kind != domain.MemberKindHuman {
		return domain.ActionCardPayload{}, domain.NewError(domain.CodePermissionDenied, "human member required")
	}
	now := time.Now().UTC()
	var updated domain.ActionCardPayload
	var events []domain.SpaceEvent

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var convID, payloadRaw string
		err := tx.QueryRowContext(ctx,
			`SELECT conversation_id, payload_json
			 FROM messages
			 WHERE id = ? AND space_id = ? AND kind = 'action' AND action_kind = ? AND deleted_at IS NULL`,
			messageID, actor.SpaceID, string(domain.ActionActionCard),
		).Scan(&convID, &payloadRaw)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.NewError(domain.CodeNotFound, "action card not found")
		}
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "load action card", err)
		}
		if _, err := canAccessConversation(ctx, tx, actor, convID); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(payloadRaw), &updated); err != nil {
			return domain.NewError(domain.CodeInternal, "corrupt action card payload")
		}
		if updated.CardType != domain.ActionCardCommandPanel && actor.AccessLevel == domain.AccessMember {
			return domain.NewError(domain.CodePermissionDenied, "owner or admin access required")
		}
		if updated.Status != domain.ActionCardPending {
			return domain.NewError(domain.CodeConflict, "action card is no longer pending")
		}
		if updated.CardType == domain.ActionCardCommandPanel && len(updated.Params) > 0 {
			var params domain.CommandPanelParams
			if err := json.Unmarshal(updated.Params, &params); err == nil && params.Dismissible != nil && !*params.Dismissible {
				return domain.NewError(domain.CodeInvalidArgument, "action card cannot be dismissed")
			}
		}
		updated.Status = domain.ActionCardDismissed
		updated.ExecutedByMemberID = actor.ID
		updated.ExecutedByName = actor.DisplayName
		updated.ExecutedAt = &now

		nextRaw, err := json.Marshal(updated)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "encode dismissed action card", err)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE messages SET payload_json = ?, edited_at = ? WHERE id = ?`,
			string(nextRaw), store.FormatTime(now), messageID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "dismiss action card", err)
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.updated", map[string]any{
			"message_id":      messageID,
			"conversation_id": convID,
			"action_kind":     domain.ActionActionCard,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.ActionCardPayload{}, err
	}
	s.dispatchPostCommit(events, nil)
	return updated, nil
}

type CommandPanelCreateInput struct {
	Title       string
	Description string
	Params      domain.CommandPanelParams
}

type ExecuteCommandPanelInput struct {
	ButtonID string
	Values   map[string]any
}

type ExecuteCommandPanelResult struct {
	ActionCard   domain.ActionCardPayload `json:"action_card"`
	ReplyMessage domain.Message           `json:"reply_message"`
}

func validateCommandPanelParams(title, desc string, in domain.CommandPanelParams) (string, string, domain.CommandPanelParams, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "title is required")
	}
	if len([]rune(title)) > 120 {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "title exceeds 120 characters")
	}
	desc = strings.TrimSpace(desc)
	if len([]rune(desc)) > 600 {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "description exceeds 600 characters")
	}

	out := domain.CommandPanelParams{
		Tone:        strings.TrimSpace(in.Tone),
		Badge:       strings.TrimSpace(in.Badge),
		Hint:        strings.TrimSpace(in.Hint),
		Dismissible: in.Dismissible,
	}
	switch out.Tone {
	case "", "default":
		out.Tone = "default"
	case "danger":
	default:
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "tone must be default or danger")
	}
	if len([]rune(out.Badge)) > 32 {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "badge exceeds 32 characters")
	}
	if len([]rune(out.Hint)) > 80 {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "hint exceeds 80 characters")
	}
	if len(in.Fields) > 8 {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "at most 8 fields are allowed")
	}
	for i, f := range in.Fields {
		lbl := strings.TrimSpace(f.Label)
		val := strings.TrimSpace(f.Value)
		tone := strings.TrimSpace(f.Tone)
		if lbl == "" || val == "" {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("field[%d] requires label and value", i))
		}
		if len([]rune(lbl)) > 32 || len([]rune(val)) > 240 {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("field[%d] exceeds length limit", i))
		}
		switch tone {
		case "", "online", "danger", "muted":
		default:
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("field[%d] has invalid tone %q", i, tone))
		}
		out.Fields = append(out.Fields, domain.CommandPanelField{Label: lbl, Value: val, Tone: tone})
	}

	if len(in.Inputs) > 4 {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "at most 4 inputs are allowed")
	}
	seenInputs := make(map[string]bool, len(in.Inputs))
	for i, inp := range in.Inputs {
		id := strings.TrimSpace(inp.ID)
		lbl := strings.TrimSpace(inp.Label)
		kind := strings.TrimSpace(inp.Kind)
		if id == "" || lbl == "" {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("input[%d] requires id and label", i))
		}
		if len([]rune(id)) > 48 || len([]rune(lbl)) > 64 {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("input[%d] exceeds length limit", i))
		}
		if seenInputs[id] {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("duplicate input id %q", id))
		}
		seenInputs[id] = true

		clean := domain.CommandPanelInput{
			ID:          id,
			Label:       lbl,
			Kind:        kind,
			Default:     strings.TrimSpace(inp.Default),
			DefaultBool: inp.DefaultBool,
		}
		switch kind {
		case "select":
			if len(inp.Options) < 2 || len(inp.Options) > 6 {
				return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("select input %q must have 2 to 6 options", id))
			}
			seenOpts := make(map[string]bool, len(inp.Options))
			for _, opt := range inp.Options {
				v := strings.TrimSpace(opt.Value)
				l := strings.TrimSpace(opt.Label)
				if v == "" {
					return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("select input %q has empty option value", id))
				}
				if l == "" {
					l = v
				}
				if seenOpts[v] {
					return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("select input %q has duplicate option %q", id, v))
				}
				seenOpts[v] = true
				clean.Options = append(clean.Options, domain.CommandPanelOption{Value: v, Label: l})
			}
			if clean.Default == "" {
				clean.Default = clean.Options[0].Value
			} else if !seenOpts[clean.Default] {
				return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("select input %q default %q is not in options", id, clean.Default))
			}
		case "toggle":
		default:
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("input %q has unsupported kind %q", id, kind))
		}
		out.Inputs = append(out.Inputs, clean)
	}

	if len(in.Buttons) < 1 || len(in.Buttons) > 4 {
		return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, "buttons must contain 1 to 4 entries")
	}
	seenBtns := make(map[string]bool, len(in.Buttons))
	for i, btn := range in.Buttons {
		id := strings.TrimSpace(btn.ID)
		lbl := strings.TrimSpace(btn.Label)
		variant := strings.TrimSpace(btn.Variant)
		if id == "" || lbl == "" {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("button[%d] requires id and label", i))
		}
		if len([]rune(id)) > 48 || len([]rune(lbl)) > 48 {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("button[%d] exceeds length limit", i))
		}
		if seenBtns[id] {
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("duplicate button id %q", id))
		}
		seenBtns[id] = true
		if variant == "" {
			if i == 0 {
				if out.Tone == "danger" {
					variant = "danger"
				} else {
					variant = "primary"
				}
			} else {
				variant = "secondary"
			}
		}
		switch variant {
		case "primary", "secondary", "danger", "ghost":
		default:
			return "", "", domain.CommandPanelParams{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("button %q has invalid variant %q", id, variant))
		}
		out.Buttons = append(out.Buttons, domain.CommandPanelButton{ID: id, Label: lbl, Variant: variant})
	}
	return title, desc, out, nil
}

// CreateCommandPanel posts an interactive command.panel Action Card in the target conversation.
func (s *Service) CreateCommandPanel(ctx context.Context, actor domain.Member, convID string, in CommandPanelCreateInput) (domain.Message, error) {
	title, desc, params, err := validateCommandPanelParams(in.Title, in.Description, in.Params)
	if err != nil {
		return domain.Message{}, err
	}
	paramsRaw, err := json.Marshal(params)
	if err != nil {
		return domain.Message{}, domain.WrapError(domain.CodeInternal, "encode command panel params", err)
	}
	payload := domain.ActionCardPayload{
		Version:     1,
		CardType:    domain.ActionCardCommandPanel,
		Status:      domain.ActionCardPending,
		Title:       title,
		Description: desc,
		Params:      paramsRaw,
	}
	payloadRaw, err := json.Marshal(payload)
	if err != nil {
		return domain.Message{}, domain.WrapError(domain.CodeInternal, "encode command panel payload", err)
	}

	var msg domain.Message
	var events []domain.SpaceEvent
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		targetConvID, err := resolveProposalConversationTx(ctx, tx, actor, strings.TrimSpace(convID))
		if err != nil {
			return err
		}
		inserted, err := insertMessageTx(ctx, tx, targetConvID, actor, domain.MessageKindAction, "", domain.ActionActionCard, string(payloadRaw), false, nil)
		if err != nil {
			return err
		}
		if err := advanceReadSeqTx(ctx, tx, targetConvID, actor.ID, inserted.Seq); err != nil {
			return err
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
			"message_id":      inserted.ID,
			"conversation_id": targetConvID,
			"seq":             inserted.Seq,
			"kind":            "action",
			"action_kind":     domain.ActionActionCard,
		})
		if err != nil {
			return err
		}
		msg = inserted
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Message{}, err
	}
	s.dispatchPostCommit(events, nil)
	return msg, nil
}

// ExecuteCommandPanel resolves a pending command.panel Action Card with the human's chosen button
// and input values, and posts a structured reply message in the same conversation to wake the author agent.
func (s *Service) ExecuteCommandPanel(ctx context.Context, actor domain.Member, messageID string, in ExecuteCommandPanelInput) (ExecuteCommandPanelResult, error) {
	if actor.Kind != domain.MemberKindHuman {
		return ExecuteCommandPanelResult{}, domain.NewError(domain.CodePermissionDenied, "human member required")
	}
	buttonID := strings.TrimSpace(in.ButtonID)
	if buttonID == "" {
		return ExecuteCommandPanelResult{}, domain.NewError(domain.CodeInvalidArgument, "button_id is required")
	}

	now := time.Now().UTC()
	var updated domain.ActionCardPayload
	var replyMsg domain.Message
	var events []domain.SpaceEvent
	var wakes []wakeTarget

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var convID, authorID, payloadRaw string
		err := tx.QueryRowContext(ctx,
			`SELECT conversation_id, author_member_id, payload_json
			 FROM messages
			 WHERE id = ? AND space_id = ? AND kind = 'action' AND action_kind = ? AND deleted_at IS NULL`,
			messageID, actor.SpaceID, string(domain.ActionActionCard),
		).Scan(&convID, &authorID, &payloadRaw)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.NewError(domain.CodeNotFound, "action card not found")
		}
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "load action card", err)
		}
		meta, err := canAccessConversation(ctx, tx, actor, convID)
		if err != nil {
			return err
		}
		if err := checkNotArchived(ctx, tx, meta); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(payloadRaw), &updated); err != nil {
			return domain.NewError(domain.CodeInternal, "corrupt action card payload")
		}
		if updated.CardType != domain.ActionCardCommandPanel {
			return domain.NewError(domain.CodeInvalidArgument, "action card is not a command.panel")
		}
		if updated.Status != domain.ActionCardPending {
			return domain.NewError(domain.CodeConflict, "action card is no longer pending")
		}
		var params domain.CommandPanelParams
		if err := json.Unmarshal(updated.Params, &params); err != nil {
			return domain.NewError(domain.CodeInternal, "corrupt command panel params")
		}

		var chosenBtn *domain.CommandPanelButton
		for i := range params.Buttons {
			if params.Buttons[i].ID == buttonID {
				chosenBtn = &params.Buttons[i]
				break
			}
		}
		if chosenBtn == nil {
			return domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("unknown button_id %q", buttonID))
		}

		// Validate & normalize input values.
		inputByID := make(map[string]domain.CommandPanelInput, len(params.Inputs))
		for _, inp := range params.Inputs {
			inputByID[inp.ID] = inp
		}
		for k := range in.Values {
			if _, ok := inputByID[k]; !ok {
				return domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("unknown input %q", k))
			}
		}
		normalizedValues := make(map[string]any, len(params.Inputs))
		valueParts := make([]string, 0, len(params.Inputs))
		for _, inp := range params.Inputs {
			raw, provided := in.Values[inp.ID]
			switch inp.Kind {
			case "select":
				var val string
				if !provided || raw == nil {
					val = inp.Default
					if val == "" && len(inp.Options) > 0 {
						val = inp.Options[0].Value
					}
				} else {
					s, ok := raw.(string)
					if !ok {
						return domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("input %q must be a string", inp.ID))
					}
					val = strings.TrimSpace(s)
				}
				valid := false
				for _, opt := range inp.Options {
					if opt.Value == val {
						valid = true
						break
					}
				}
				if !valid {
					return domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("invalid option %q for input %q", val, inp.ID))
				}
				normalizedValues[inp.ID] = val
				valueParts = append(valueParts, fmt.Sprintf("`%s=%s`", inp.ID, val))
			case "toggle":
				var val bool
				if !provided || raw == nil {
					val = inp.DefaultBool
				} else {
					b, ok := raw.(bool)
					if !ok {
						return domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("input %q must be a boolean", inp.ID))
					}
					val = b
				}
				normalizedValues[inp.ID] = val
				valueParts = append(valueParts, fmt.Sprintf("`%s=%t`", inp.ID, val))
			}
		}
		if len(normalizedValues) == 0 {
			normalizedValues = nil
		}

		res := domain.CommandPanelResult{
			ButtonID:    chosenBtn.ID,
			ButtonLabel: chosenBtn.Label,
			Values:      normalizedValues,
		}
		resRaw, err := json.Marshal(res)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "encode command panel result", err)
		}
		updated.Status = domain.ActionCardExecuted
		updated.Result = resRaw
		updated.ExecutedByMemberID = actor.ID
		updated.ExecutedByName = actor.DisplayName
		updated.ExecutedAt = &now

		nextRaw, err := json.Marshal(updated)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "encode updated action card", err)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE messages SET payload_json = ?, edited_at = ? WHERE id = ?`,
			string(nextRaw), store.FormatTime(now), messageID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update action card", err)
		}
		updEv, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.updated", map[string]any{
			"message_id":      messageID,
			"conversation_id": convID,
			"action_kind":     domain.ActionActionCard,
		})
		if err != nil {
			return err
		}
		events = append(events, updEv)

		// Post structured reply message and wake the card-authoring agent if active.
		var authorKind, authorName string
		var retiredAt sql.NullString
		var mentionIDs []string
		var prefix string
		if err := tx.QueryRowContext(ctx,
			`SELECT kind, display_name, retired_at FROM members WHERE id = ?`,
			authorID,
		).Scan(&authorKind, &authorName, &retiredAt); err == nil && authorKind == string(domain.MemberKindAgent) && !retiredAt.Valid {
			mentionIDs = []string{authorID}
			prefix = "@" + authorName + " "
		}
		body := fmt.Sprintf("%s%s → **%s** (`%s`)", prefix, updated.Title, chosenBtn.Label, chosenBtn.ID)
		if len(valueParts) > 0 {
			body += " · " + strings.Join(valueParts, ", ")
		}
		replyMsg, err = insertMessageAtTx(ctx, tx, meta.ID, actor, domain.MessageKindText, body, "", "{}", false, mentionIDs, now)
		if err != nil {
			return err
		}
		if err := advanceReadSeqTx(ctx, tx, meta.ID, actor.ID, replyMsg.Seq); err != nil {
			return err
		}
		taskTerminal, err := isTaskTerminalTx(ctx, tx, meta)
		if err != nil {
			return err
		}
		createdEv, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
			"message_id":             replyMsg.ID,
			"conversation_id":        meta.ID,
			"parent_conversation_id": meta.ParentConversationID,
			"root_message_id":        meta.RootMessageID,
			"task_id":                meta.TaskID,
			"seq":                    replyMsg.Seq,
			"author_member_id":       actor.ID,
		})
		if err != nil {
			return err
		}
		events = append(events, createdEv)

		outcome, err := computeAgentWakesTx(ctx, tx, meta, actor.ID, false, mentionIDs, wakePolicy{taskTerminal: taskTerminal})
		if err != nil {
			return err
		}
		wakes = outcome.wakes
		return nil
	})
	if err != nil {
		return ExecuteCommandPanelResult{}, err
	}
	s.dispatchPostCommit(events, wakes)
	return ExecuteCommandPanelResult{ActionCard: updated, ReplyMessage: replyMsg}, nil
}
