-- 0015_network_diagram_uplink_port.sql
-- Store which MikroTik port an OLT connects to for Network Diagram (Feature 36).

ALTER TABLE olts
  ADD COLUMN IF NOT EXISTS uplink_port text;
