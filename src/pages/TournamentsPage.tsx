import { AIImageGenerator } from '@/components/AIImageGenerator';
import { AdSlot } from '@/components/ads/AdSlot';
import { useState, useEffect } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import Header from '@/components/Header';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import AuthModal from '@/components/AuthModal';
import { Trophy, Users, Calendar, IndianRupee, Gamepad2, Clock, CheckCircle, Plus, Crown, Key, Copy, ImagePlus, X, Timer } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { format } from 'date-fns';
import { toast } from 'sonner';

interface Tournament {
  id: string;
  title: string;
  description: string | null;
  game_name: string;
  game_mode: string;
  max_players: number;
  entry_fee: number;
  prize_pool: number;
  start_time: string;
  status: string;
  image_url: string | null;
  created_at: string;
  created_by: string | null;
  winner_id: string | null;
  room_id: string | null;
  room_password: string | null;
  participant_count?: number;
  has_joined?: boolean;
  winner_email?: string;
}

const TournamentsPage = () => {
  const { user, profile, refreshProfile } = useAuth();
  const [tournaments, setTournaments] = useState<Tournament[]>([]);
  const [loading, setLoading] = useState(true);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [filter, setFilter] = useState<'all' | 'mine'>('all');
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);

  const formatCountdown = (target: string) => {
    const diff = new Date(target).getTime() - now;
    if (diff <= 0) return 'Started';
    const d = Math.floor(diff / 86400000);
    const h = Math.floor((diff % 86400000) / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    return `${m}m ${s}s`;
  };

  const [creating, setCreating] = useState(false);
  
  const [joinTarget, setJoinTarget] = useState<Tournament | null>(null);
  const [ffName, setFfName] = useState('');
  const [ffUid, setFfUid] = useState('');
  const [newTournament, setNewTournament] = useState({
    title: '', description: '', game_name: 'Free Fire', game_mode: 'Battle Royale', max_players: '50',
    entry_fee: '0', prize_pool: '0', start_time: '', image_url: '',
  });
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [coverPreview, setCoverPreview] = useState<string | null>(null);

  useEffect(() => {
    fetchTournaments();
  }, [user]);

  const fetchTournaments = async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('tournament_public_catalog')
        .select('id, title, description, game_name, game_mode, max_players, entry_fee, prize_pool, start_time, status, image_url, created_by, created_at, updated_at, winner_id')
        .order('start_time', { ascending: true });

      if (error) throw error;

      const enriched = await Promise.all(
        (data || []).map(async (t: any) => {
          const { data: participantCount } = await supabase.rpc('get_tournament_participant_count', {
            _tournament_id: t.id,
          });

          let has_joined = false;
          if (user) {
            const { data: participation } = await supabase
              .from('tournament_participants')
              .select('id')
              .eq('tournament_id', t.id)
              .eq('user_id', user.id)
              .maybeSingle();
            has_joined = !!participation;
          }

          let room_id: string | null = null;
          let room_password: string | null = null;
          if (user && (has_joined || t.created_by === user.id)) {
            const { data: credentials } = await supabase.rpc('get_tournament_credentials', {
              _tournament_id: t.id,
            });
            room_id = credentials?.[0]?.room_id ?? null;
            room_password = credentials?.[0]?.room_password ?? null;
          }

          // Get winner email if exists
          let winner_email: string | undefined;
          if (t.winner_id) {
            const { data: winnerProfile } = await supabase
              .from('profiles')
              .select('email')
              .eq('user_id', t.winner_id)
              .maybeSingle();
            winner_email = winnerProfile?.email;
          }

          return { ...t, room_id, room_password, participant_count: participantCount || 0, has_joined, winner_email };
        })
      );

      setTournaments(enriched);
    } catch (error) {
      console.error('Error fetching tournaments:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleCreateTournament = async () => {
    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    if (!newTournament.title || !newTournament.start_time) {
      toast.error('Please fill in title and start time');
      return;
    }
    setCreating(true);
    try {
      let uploadedImageUrl: string | null = null;

      if (coverFile) {
        const fileExt = coverFile.name.split('.').pop();
        const fileName = `${user.id}-${Date.now()}.${fileExt}`;
        const { error: uploadError, data: uploadData } = await supabase.storage
          .from('tournament-covers')
          .upload(fileName, coverFile, { cacheControl: '3600', upsert: false });
        if (uploadError) throw uploadError;
        const { data: publicUrlData } = supabase.storage
          .from('tournament-covers')
          .getPublicUrl(fileName);
        uploadedImageUrl = publicUrlData.publicUrl;
      }

      const { error } = await supabase.from('tournaments').insert({
        title: newTournament.title,
        description: newTournament.description || null,
        game_name: newTournament.game_name,
        game_mode: newTournament.game_mode,
        max_players: parseInt(newTournament.max_players),
        entry_fee: parseFloat(newTournament.entry_fee),
        prize_pool: parseFloat(newTournament.prize_pool),
        start_time: newTournament.start_time,
        created_by: user.id,
        image_url: uploadedImageUrl,
      });
      if (error) throw error;
      toast.success('Tournament created!');
      setShowCreateForm(false);
      setNewTournament({ title: '', description: '', game_name: 'Free Fire', game_mode: 'Battle Royale', max_players: '50', entry_fee: '0', prize_pool: '0', start_time: '', image_url: '' });
      setCoverFile(null);
      setCoverPreview(null);
      fetchTournaments();
    } catch (error: any) {
      toast.error(error.message || 'Failed to create tournament');
    } finally {
      setCreating(false);
    }
  };

  const openJoinDialog = (tournament: Tournament) => {
    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    if (!profile) return;
    if (tournament.entry_fee > 0 && profile.balance < tournament.entry_fee) {
      toast.error('Insufficient balance! Please add money first.');
      return;
    }
    setJoinTarget(tournament);
    setFfName('');
    setFfUid('');
    
  };

  const handleJoinConfirm = async () => {
    if (!user || !profile || !joinTarget) return;

    if (!ffName.trim() || !ffUid.trim()) {
      toast.error('Please enter your Free Fire Name and UID');
      return;
    }

    setJoiningId(joinTarget.id);
    
    try {
      const { data, error } = await supabase.rpc('join_tournament', {
        _tournament_id: joinTarget.id,
        _ff_name: ffName.trim(),
        _ff_uid: ffUid.trim(),
      });
      if (error) throw error;
      const result = data as { ok?: boolean; reason?: string };
      if (!result?.ok) {
        const messages: Record<string, string> = {
          not_open: 'This tournament is no longer accepting players.',
          already_joined: 'You have already joined this tournament.',
          full: 'This tournament is full.',
          insufficient_balance: 'Insufficient balance! Please add money first.',
          invalid_player_details: 'Please enter valid Free Fire name and UID.',
        };
        throw new Error(messages[result?.reason || ''] || 'Failed to join tournament');
      }

      toast.success('Successfully joined the tournament!');
      await refreshProfile();
      fetchTournaments();
    } catch (error: any) {
      toast.error(error.message || 'Failed to join tournament');
    } finally {
      setJoiningId(null);
      setJoinTarget(null);
    }
  };

  const handleLeave = async (tournament: Tournament) => {
    if (!user) return;
    setJoiningId(tournament.id);
    try {
      const { data, error } = await supabase.rpc('leave_tournament', {
        _tournament_id: tournament.id,
      });
      if (error) throw error;
      const result = data as { ok?: boolean; reason?: string; refunded?: boolean };
      if (!result?.ok) {
        const messages: Record<string, string> = {
          not_open: 'You can only leave before the tournament starts.',
          not_joined: 'You have not joined this tournament.',
        };
        throw new Error(messages[result?.reason || ''] || 'Failed to leave tournament');
      }

      await refreshProfile();
      toast.success(result.refunded ? 'Left the tournament. Entry fee refunded.' : 'Left the tournament.');
      fetchTournaments();
    } catch (error: any) {
      toast.error(error.message || 'Failed to leave tournament');
    } finally {
      setJoiningId(null);
    }
  };

  const formatPrice = (price: number) =>
    new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(price);

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'upcoming':
        return <Badge className="bg-blue-500/20 text-blue-400 border-blue-500/30"><Clock className="h-3 w-3 mr-1" /> Upcoming</Badge>;
      case 'ongoing':
        return <Badge className="bg-green-500/20 text-green-400 border-green-500/30"><Gamepad2 className="h-3 w-3 mr-1" /> Ongoing</Badge>;
      case 'completed':
        return <Badge className="bg-muted text-muted-foreground"><CheckCircle className="h-3 w-3 mr-1" /> Completed</Badge>;
      case 'cancelled':
        return <Badge variant="destructive">Cancelled</Badge>;
      default:
        return <Badge>{status}</Badge>;
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <Header />

      {/* Hero */}
      <section className="relative overflow-hidden border-b border-border">
        <div className="absolute inset-0 bg-gradient-to-br from-yellow-500/10 via-transparent to-primary/5" />
        <div className="container relative py-12 md:py-16 text-center space-y-4">
          <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-yellow-500/10 border border-yellow-500/20">
            <Trophy className="h-4 w-4 text-yellow-500" />
            <span className="text-sm font-medium text-yellow-500">Tournaments</span>
          </div>
          <h1 className="font-display text-3xl md:text-5xl font-black">
            Join <span className="text-gradient">Tournaments</span> & Win Prizes
          </h1>
          <p className="text-muted-foreground max-w-lg mx-auto">
            Compete with other players, pay entry fees from your balance, and win exciting prizes!
          </p>
          {user && (
            <Button variant="gaming" onClick={() => setShowCreateForm(!showCreateForm)}>
              <Plus className="h-4 w-4 mr-1" /> Create Tournament
            </Button>
          )}
        </div>
      </section>

      <div className="container pt-6">
        <AdSlot slot="tournaments-top" />
      </div>

      {/* Create Tournament Form */}
      {showCreateForm && (
        <section className="container py-6">
          <Card className="card-gaming max-w-2xl mx-auto">
            <CardContent className="p-6 space-y-4">
              <h3 className="font-display font-bold text-lg">Create New Tournament</h3>
              <Input placeholder="Tournament Title *" value={newTournament.title} onChange={(e) => setNewTournament({...newTournament, title: e.target.value})} />
              <Input placeholder="Game Name (e.g. Free Fire, PUBG, COD) *" value={newTournament.game_name} onChange={(e) => setNewTournament({...newTournament, game_name: e.target.value})} />
              <Textarea placeholder="Description (optional)" value={newTournament.description} onChange={(e) => setNewTournament({...newTournament, description: e.target.value})} />

              {/* Cover Image Upload */}
              <div className="space-y-2">
                <Label className="text-sm font-medium">Cover Image</Label>
                {coverPreview ? (
                  <div className="relative rounded-lg overflow-hidden border border-border aspect-video">
                    <img src={coverPreview} alt="Cover preview" className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => { setCoverFile(null); setCoverPreview(null); }}
                      className="absolute top-2 right-2 p-1 rounded-full bg-black/60 text-white hover:bg-black/80 transition-colors"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <label className="flex flex-col items-center justify-center gap-2 w-full h-32 rounded-lg border-2 border-dashed border-border bg-muted/30 cursor-pointer hover:bg-muted/50 transition-colors">
                    <ImagePlus className="h-8 w-8 text-muted-foreground" />
                    <span className="text-sm text-muted-foreground">Click to upload cover image</span>
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) {
                          setCoverFile(file);
                          setCoverPreview(URL.createObjectURL(file));
                        }
                      }}
                    />
                  </label>
                )}

                <AIImageGenerator
                  title="AI Tournament Cover"
                  hint="Cover image na thakle AI diye banaye nin."
                  fileName="tournament-cover.png"
                  source="tournament"
                  buildPrompt={() =>
                    `Create an epic esports tournament banner poster. Game: ${newTournament.game_name}. Mode: ${newTournament.game_mode}. Title text theme: "${newTournament.title || 'Tournament'}". Dark charcoal background, neon orange glow, dramatic lighting, trophy and battle royale action silhouettes, 16:9 cinematic composition. No readable small text, no real brand logos.`
                  }
                  onGenerated={(file, dataUrl) => {
                    setCoverFile(file);
                    setCoverPreview(dataUrl);
                  }}
                />
              </div>


              <div className="grid grid-cols-2 gap-3">
                <Select value={newTournament.game_mode} onValueChange={(v) => setNewTournament({...newTournament, game_mode: v})}>
                  <SelectTrigger><SelectValue placeholder="Game Mode" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="Battle Royale">Battle Royale</SelectItem>
                    <SelectItem value="Clash Squad">Clash Squad</SelectItem>
                    <SelectItem value="CS Custom">CS Custom</SelectItem>
                    <SelectItem value="Lone Wolf">Lone Wolf</SelectItem>
                    <SelectItem value="Craftland 1v1">Craftland 1v1</SelectItem>
                    <SelectItem value="Craftland 2v2">Craftland 2v2</SelectItem>
                    <SelectItem value="Craftland 4v4">Craftland 4v4</SelectItem>
                    <SelectItem value="Free For All">Free For All</SelectItem>
                    <SelectItem value="Custom Room">Custom Room</SelectItem>
                  </SelectContent>
                </Select>
                <Input type="number" placeholder="Max Players" value={newTournament.max_players} onChange={(e) => setNewTournament({...newTournament, max_players: e.target.value})} />
                <Input type="number" placeholder="Entry Fee (₹)" value={newTournament.entry_fee} onChange={(e) => setNewTournament({...newTournament, entry_fee: e.target.value})} />
                <Input type="number" placeholder="Prize Pool (₹)" value={newTournament.prize_pool} onChange={(e) => setNewTournament({...newTournament, prize_pool: e.target.value})} />
              </div>
              <Input type="datetime-local" value={newTournament.start_time} onChange={(e) => setNewTournament({...newTournament, start_time: e.target.value})} />
              <div className="flex gap-2">
                <Button variant="gaming" onClick={handleCreateTournament} disabled={creating}>
                  {creating ? 'Creating...' : 'Create Tournament'}
                </Button>
                <Button variant="outline" onClick={() => setShowCreateForm(false)}>Cancel</Button>
              </div>
            </CardContent>
          </Card>
        </section>
      )}

      {/* Tournaments List */}
      <section className="container py-10">
        {user && (
          <Tabs value={filter} onValueChange={(v) => setFilter(v as 'all' | 'mine')} className="mb-6">
            <TabsList className="grid w-full max-w-md mx-auto grid-cols-2">
              <TabsTrigger value="all">All Tournaments</TabsTrigger>
              <TabsTrigger value="mine">
                My Tournaments ({tournaments.filter(t => t.has_joined).length})
              </TabsTrigger>
            </TabsList>
          </Tabs>
        )}

        {(() => {
          const visible = filter === 'mine' ? tournaments.filter(t => t.has_joined) : tournaments;
          if (loading) {
            return (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {[...Array(6)].map((_, i) => (
                  <div key={i} className="card-gaming overflow-hidden">
                    <Skeleton className="h-40 w-full" />
                    <div className="p-4 space-y-3">
                      <Skeleton className="h-6 w-3/4" />
                      <Skeleton className="h-4 w-full" />
                      <Skeleton className="h-10 w-full" />
                    </div>
                  </div>
                ))}
              </div>
            );
          }
          if (visible.length === 0) {
            return (
              <div className="text-center py-16">
                <div className="w-20 h-20 mx-auto mb-4 rounded-full bg-muted flex items-center justify-center">
                  <Trophy className="h-10 w-10 text-muted-foreground" />
                </div>
                <h3 className="font-display text-xl font-bold mb-2">
                  {filter === 'mine' ? "You haven't joined any tournaments yet" : 'No Tournaments Yet'}
                </h3>
                <p className="text-muted-foreground">
                  {filter === 'mine' ? 'Browse all tournaments and join one to see it here!' : 'Check back later for upcoming tournaments!'}
                </p>
              </div>
            );
          }
          return (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {visible.map((t) => (
                <Card key={t.id} className="card-gaming overflow-hidden group">
                  <div className="relative h-40 bg-gradient-to-br from-primary/20 to-yellow-500/20 flex items-center justify-center">
                    {t.image_url ? (
                      <img src={t.image_url} alt={t.title} className="w-full h-full object-cover" />
                    ) : (
                      <Trophy className="h-16 w-16 text-yellow-500/50" />
                    )}
                    <div className="absolute top-3 right-3">{getStatusBadge(t.status)}</div>
                  </div>

                  <CardContent className="p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="font-display font-bold text-lg">{t.title}</h3>
                      <Badge variant="outline" className="text-xs">{t.game_name}</Badge>
                    </div>

                    {t.has_joined && t.status === 'upcoming' && (
                      <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-yellow-500/10 border border-yellow-500/20">
                        <div className="flex items-center gap-2 text-sm font-medium text-yellow-500">
                          <Timer className="h-4 w-4" />
                          <span>Starts in</span>
                        </div>
                        <span className="font-mono font-bold text-yellow-500 text-sm">
                          {formatCountdown(t.start_time)}
                        </span>
                      </div>
                    )}

                    {t.description && (
                      <p className="text-sm text-muted-foreground line-clamp-2">{t.description}</p>
                    )}

                    <div className="grid grid-cols-2 gap-2 text-sm">
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <Gamepad2 className="h-4 w-4" />
                        <span>{t.game_mode}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <Users className="h-4 w-4" />
                        <span>{t.participant_count}/{t.max_players}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <IndianRupee className="h-4 w-4" />
                        <span>Entry: {t.entry_fee > 0 ? formatPrice(t.entry_fee) : 'Free'}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-yellow-500">
                        <Trophy className="h-4 w-4" />
                        <span>Prize: {formatPrice(t.prize_pool)}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-muted-foreground col-span-2">
                        <Calendar className="h-4 w-4" />
                        <span>{format(new Date(t.start_time), 'MMM dd, yyyy hh:mm a')}</span>
                      </div>
                    </div>

                    {t.winner_id && t.winner_email && (
                      <div className="flex items-center gap-2 p-2 rounded-lg bg-yellow-500/10 border border-yellow-500/20">
                        <Crown className="h-4 w-4 text-yellow-500" />
                        <span className="text-sm font-medium text-yellow-500">Winner: {t.winner_email}</span>
                      </div>
                    )}

                    {t.has_joined && t.room_id && (
                      <div className="p-3 rounded-lg bg-primary/10 border border-primary/20 space-y-2">
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <Key className="h-4 w-4 text-primary" />
                          <span>Room Details</span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span className="text-xs text-muted-foreground">Room ID:</span>
                          <button
                            className="flex items-center gap-1 text-sm font-mono font-bold hover:text-primary transition-colors"
                            onClick={() => { navigator.clipboard.writeText(t.room_id!); toast.success('Room ID copied!'); }}
                          >
                            {t.room_id} <Copy className="h-3 w-3" />
                          </button>
                        </div>
                        {t.room_password && (
                          <div className="flex items-center justify-between">
                            <span className="text-xs text-muted-foreground">Password:</span>
                            <button
                              className="flex items-center gap-1 text-sm font-mono font-bold hover:text-primary transition-colors"
                              onClick={() => { navigator.clipboard.writeText(t.room_password!); toast.success('Password copied!'); }}
                            >
                              {t.room_password} <Copy className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {t.status === 'upcoming' && (
                      <>
                        {t.has_joined ? (
                          <div className="flex gap-2">
                            <Badge className="flex-1 justify-center py-2 bg-green-500/20 text-green-400 border-green-500/30">
                              <CheckCircle className="h-4 w-4 mr-1" /> Joined
                            </Badge>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleLeave(t)}
                              disabled={joiningId === t.id}
                            >
                              Leave
                            </Button>
                          </div>
                        ) : t.participant_count! >= t.max_players ? (
                          <Badge className="w-full justify-center py-2" variant="destructive">Full</Badge>
                        ) : (
                          <Button
                            variant="gaming"
                            className="w-full"
                            onClick={() => openJoinDialog(t)}
                            disabled={joiningId === t.id}
                          >
                            {joiningId === t.id ? 'Joining...' : `Join Tournament${t.entry_fee > 0 ? ` (${formatPrice(t.entry_fee)})` : ''}`}
                          </Button>
                        )}
                      </>
                    )}

                    {t.status === 'ongoing' && (
                      <Badge className="w-full justify-center py-2 bg-green-500/20 text-green-400 border-green-500/30">
                        Match In Progress
                      </Badge>
                    )}

                    {t.status === 'completed' && !t.winner_id && (
                      <Badge className="w-full justify-center py-2" variant="secondary">
                        Tournament Ended
                      </Badge>
                    )}

                    {t.status === 'completed' && t.winner_id && !t.winner_email && (
                      <Badge className="w-full justify-center py-2 bg-yellow-500/20 text-yellow-400 border-yellow-500/30">
                        <Crown className="h-4 w-4 mr-1" /> Prize Distributed
                      </Badge>
                    )}
                  </CardContent>
                </Card>
              ))}
            </div>
          );
        })()}

      </section>

      {/* Join Dialog for FF Name & UID */}
      <Dialog open={!!joinTarget} onOpenChange={(open) => { if (!open) setJoinTarget(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Enter Your Game Details</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <p className="text-sm text-muted-foreground">
              Tournament: <span className="font-semibold text-foreground">{joinTarget?.title}</span>
            </p>
            <div className="space-y-2">
              <Label htmlFor="ff-name">Free Fire Name *</Label>
              <Input id="ff-name" placeholder="Enter your in-game name" value={ffName} onChange={(e) => setFfName(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ff-uid">Free Fire UID *</Label>
              <Input id="ff-uid" placeholder="Enter your UID" value={ffUid} onChange={(e) => setFfUid(e.target.value)} />
            </div>
            {joinTarget && joinTarget.entry_fee > 0 && (
              <p className="text-sm text-muted-foreground">Entry Fee: <span className="font-bold text-yellow-500">{formatPrice(joinTarget.entry_fee)}</span> will be deducted from your balance.</p>
            )}
            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setJoinTarget(null)}>Cancel</Button>
              <Button variant="gaming" onClick={handleJoinConfirm} disabled={joiningId !== null}>
                {joiningId !== null ? 'Joining...' : 'Join Now'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <AuthModal isOpen={authModalOpen} onClose={() => setAuthModalOpen(false)} defaultTab="login" />
    </div>
  );
};

export default TournamentsPage;
