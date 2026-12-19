"""Trial instrumentation, loaded in the simulator node only."""
import os, sys
if os.path.basename(sys.argv[0]) == 'sim_node' and os.environ.get('TRIAL_DIR'):
    import monitor
