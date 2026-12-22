export type Tone = "accent" | "violet" | "success" | "warning" | "danger" | "neutral";

export interface Cinema {
  id: number;
  name: string;
  created_at: string;
  updated_at: string;
  halls_count?: number;
}

export interface HallEstimate {
  estimated: boolean;
  hall_id?: number;
  hall_name?: string;
  floor_area_m2: number;
  volume_m3: number;
  capacity_people: number;
  max_viewers: number;
  assumed_quality: string;
  assumed_bitrate_per_viewer_mbps: number;
  estimated_streaming_bandwidth_mbps: number;
  recommended_network_capacity_mbps: number;
  wifi_frequency: string;
  planning_ap_radius_m: number;
  planning_coverage_area_per_ap_m2: number;
  estimated_access_points: number;
  installed_access_points: number;
  access_point_gap: number;
  installed_area_per_ap_m2: number | null;
  ap_models: string;
  placement_considerations: string[];
  assumptions: string[];
  disclaimer: string;
  measured: boolean;
}

export interface ActiveMovieBrief {
  id: number;
  title: string;
  filename: string;
  hls_status: string;
  hls_quality: string | null;
  stream_ready: boolean;
}

export interface Hall {
  id: number;
  cinema_id: number;
  cinema_name?: string;
  name: string;
  width_m: number;
  length_m: number;
  height_m: number;
  capacity: number;
  wifi_ap_count: number;
  ap_models: string;
  wifi_frequency: string;
  network_interface: string;
  max_viewers: number;
  active_movie_id: number | null;
  active_movie?: ActiveMovieBrief | null;
  created_at: string;
  updated_at: string;
  estimate?: HallEstimate;
}

export interface Movie {
  id: number;
  title: string;
  filename: string;
  path: string;
  size_bytes: number;
  duration_sec: number;
  width: number;
  height: number;
  resolution: string;
  video_codec: string;
  audio_codec: string;
  fps: number;
  channels: number;
  container: string;
  thumbnail_key: string | null;
  thumbnail_url: string | null;
  compatibility: "remux" | "remux_video" | "transcode" | string;
  compatibility_notes: string;
  hls_status: "not_prepared" | "queued" | "running" | "ready" | "error" | string;
  hls_quality: string | null;
  hls_width: number | null;
  hls_height: number | null;
  hls_bitrate_kbps: number | null;
  hls_key: string | null;
  hls_error: string | null;
  hls_progress: number;
  hls_updated_at: string | null;
  added_at: string;
  stream_ready: boolean;
  active_halls: Array<{ hall_id: number; hall_name: string }>;
  job: {
    status: string;
    mode?: string;
    quality?: string;
    progress?: number;
    message?: string;
    error?: string | null;
    finished?: boolean;
  } | null;
}

export interface QrSession {
  id: number;
  hall_id: number;
  movie_id: number;
  hall_name: string;
  cinema_name: string;
  movie_title: string;
  quality: string | null;
  url: string;
  is_lan: boolean;
  created_at: string;
  expires_at: string;
  expires_at_epoch: number;
  enabled: boolean;
  revoked: boolean;
  is_expired: boolean;
  is_active: boolean;
  max_viewers: number;
  effective_max_viewers: number;
  global_max_viewers: number;
  watermark_enabled: boolean;
  seconds_remaining: number;
  total_joins: number;
  active_viewers: number;
  status: "active" | "expired" | "disabled" | "revoked";
}

export interface QrResponse {
  qr: QrSession | null;
  defaults: {
    expires_minutes: number;
    max_viewers: number;
    hall_max_viewers: number;
    global_limit: number;
    watermark_enabled: boolean;
    watermark_label: string;
  };
  hall: { id: number; name: string; cinema_name: string; active_movie_id: number | null; max_viewers?: number };
  server: { running: boolean; lan_available: boolean; base_url: string; address: string; port: number };
}

export interface SessionRow {
  id: string;
  qr_session_id: number;
  hall_id: number;
  hall_name: string;
  cinema_id: number;
  cinema_name: string;
  movie_id: number;
  movie_title: string;
  status: "active" | "paused" | "ended";
  playback_state: string;
  started_at: string;
  expires_at: string;
  last_seen_at: string;
  ended_at: string | null;
  end_reason: string | null;
  playback_position: number;
  playback_duration: number;
  playback_quality: string;
  bytes_sent: number;
  last_bandwidth_kbps: number;
  client_ip: string;
  watermark_enabled: number;
  network_ok: boolean;
  network_status: string;
  duration_seconds: number;
  last_activity_seconds_ago: number | null;
  device: string;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  level: "DEBUG" | "INFO" | "WARNING" | "ERROR" | string;
  category: string;
  message: string;
  details: Record<string, unknown>;
  session_id: string | null;
}

export interface ActivityItem extends LogEntry {}

export interface SettingsResponse {
  values: Record<string, any>;
  specs: Record<string, { kind: string; extra: Record<string, any> }>;
  meta: { data_dir: string; default_hls_dir: string; default_backup_dir: string };
  storage: Record<string, any>;
  runtime: {
    active_port: number;
    configured_port: number;
    bind_host: string;
    active_db_path: string;
    configured_db_path: string;
    data_dir: string;
    restart_required: boolean;
  };
  result?: Record<string, any>;
}

export interface BackupItem {
  name: string;
  path: string;
  size_bytes: number;
  modified_at: string | null;
}

export interface NetworkInterface {
  name: string;
  address: string;
  netmask: string;
  cidr: string;
  mac: string;
  is_up: boolean;
  is_loopback: boolean;
  speed_mbps: number;
  is_wifi: boolean;
  is_private: boolean;
}

export interface NetworkStatus {
  interfaces: NetworkInterface[];
  preferred: NetworkInterface | null;
  selected_interface: string;
  default_route_address: string | null;
  has_lan: boolean;
  has_lan_address: boolean;
  link_up: boolean;
  allowed_networks: string[];
  allowed_networks_mode: string;
  port: number;
  throughput: { sent_bps: number; recv_bps: number; total_sent_bytes: number; total_recv_bytes: number };
  checked_at: string;
  server_running?: boolean;
  active_streams?: number;
  active_sessions?: SessionRow[];
}

export interface CalibrationStep {
  id: string;
  label: string;
  status: "ok" | "warning" | "error" | "skipped" | string;
  summary: string;
  details: Record<string, any>;
}

export interface CalibrationReport {
  id?: number;
  hall_id: number;
  hall_name: string;
  cinema_name: string;
  score: number;
  readiness: "ready" | "needs_attention" | "not_ready" | string;
  readiness_label: string;
  summary: string;
  estimate: HallEstimate;
  measurements: {
    interface: NetworkInterface | null;
    connectivity: Record<string, any>;
    server_reachability: Record<string, any>;
    bandwidth: Record<string, any>;
    measured_bandwidth_mbps: number;
    signal: Record<string, any>;
    estimated_viewer_capacity_from_measurement: number;
    required_bandwidth_mbps: number;
    planning_viewer_capacity: number;
  };
  limitations: string[];
  recommended_improvements: string[];
  steps: CalibrationStep[];
  generated_at: string;
  created_at?: string;
}

export interface DashboardData {
  generated_at: string;
  hall: { id: number; name: string; cinema_name: string; max_viewers: number; effective_max_viewers: number } | null;
  server: {
    running: boolean;
    started_at: string | null;
    uptime_seconds: number;
    port: number;
    address: string;
    base_url: string;
    lan_available: boolean;
    interface: NetworkInterface | null;
    stop_reason: string | null;
    active_viewers: number;
    global_viewer_limit: number;
  };
  current_movie: (Movie & { path?: string }) | null;
  current_quality: string | null;
  viewers: { connected: number; hall_connected: number; max_allowed: number; global_max: number };
  bandwidth: { current_mbps: number; active_session_bytes: number; network_sent_mbps: number; network_received_mbps: number };
  uptime_seconds: number;
  network: {
    health: string;
    link_up: boolean;
    has_lan_address: boolean;
    preferred: NetworkInterface | null;
    selected_interface: string;
    allowed_networks: string[];
    allowed_networks_mode: string;
    default_route_address: string | null;
  };
  active_sessions: SessionRow[];
  storage: Record<string, any>;
  system: {
    cpu_percent: number;
    ram_percent: number;
    ram_used_percent: number;
    ram_total_bytes: number;
    backend_uptime_seconds: number;
    ffmpeg_available: boolean;
    ffmpeg_version: string | null;
    sampled_at: string | null;
  };
  charts: {
    viewers_over_time: Array<{ time: string; ts: number; viewers: number }>;
    bandwidth_over_time: Array<{ time: string; ts: number; mbps: number }>;
    session_durations: Array<{ id: string; started_at: string; ended_at: string; playback_quality: string; movie_title: string; hall_name: string; duration_seconds: number }>;
    daily_usage: Array<{ day: string; sessions: number; viewing_minutes: number; bandwidth_bytes: number }>;
  };
  activity: ActivityItem[];
}
