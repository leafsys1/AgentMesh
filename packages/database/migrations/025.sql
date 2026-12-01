ALTER TABLE result_cards ADD COLUMN organization_visible boolean NOT NULL DEFAULT false;

CREATE INDEX result_cards_organization ON result_cards(updated_at DESC,id DESC) WHERE organization_visible;
